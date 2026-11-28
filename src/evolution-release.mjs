import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, renameSync, existsSync, realpathSync, lstatSync, readdirSync, readlinkSync, openSync, readSync, closeSync } from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { policyDigest, evolutionSettings, fingerprint, within } from './evolution-policy.mjs';
import { validateEvolutionWorkspace, validateEvolutionBuild, artifactManifest, verifyInstalledArtifacts, assertCanonicalSource } from './evolution-repository.mjs';
import { runEvolutionCommand } from './evolution-command.mjs';
import { loadConfig } from './config.mjs';
import { safeError } from './diagnostics.mjs';
import { setPriority, tmpdir } from 'node:os';
import { copyEvolutionArtifacts, restoreEvolutionArtifacts } from './evolution-files.mjs';

export const evolutionReleases = config => join(dirname(config.stateDir), '.' + basename(config.stateDir) + '-evolution-releases');
export const evolutionWorkspaces = config => join(evolutionReleases(config), 'workspaces');
export const evolutionBuilds = config => join(evolutionReleases(config), 'builds');
export function releasePaths(config, id) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('安装任务身份无效。');
  const dir = join(evolutionReleases(config), id);
  return { dir, request: join(dir, 'request.json'), receipt: join(dir, 'receipt.json'), launcher: join(dir, 'launcher.json'), admission: join(dir, 'admission') };
}
export function writeReleaseJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (realpathSync(dirname(path)) !== resolve(dirname(path))) throw new Error('安装回执目录不能是符号链接。');
  const temporary = path + '.' + randomUUID();
  writeFileSync(temporary, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' }); renameSync(temporary, path);
}
export function readReleaseJson(path) {
  if (!existsSync(path)) return null;
  if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink() || lstatSync(path).size > 4 * 1024 * 1024) throw new Error('安装回执文件无效。');
  return JSON.parse(readFileSync(path, 'utf8'));
}
export function installerAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try { process.kill(process.platform === 'win32' ? pid : -pid, 0); return true; }
  catch (error) { return error.code === 'ESRCH' ? false : null; }
}
export function releaseObservation(config, id) {
  const paths = releasePaths(config, id), receipt = readReleaseJson(paths.receipt), launcher = readReleaseJson(paths.launcher);
  return { paths, receipt, launcher, alive: installerAlive(receipt?.pid ?? launcher?.pid) };
}
export function executableDigestBytes(file) {
  const bytes = readFileSync(file);
  if (process.platform !== 'darwin' || bytes.length < 4 ||
      ![0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(bytes.readUInt32BE())) return bytes;
  const dir = mkdtempSync(join(tmpdir(), 'darwin-executable-')), copy = join(dir, 'executable');
  try {
    writeFileSync(copy, bytes, { mode: 0o700 });
    const result = spawnSync('/usr/bin/codesign', ['--remove-signature', copy], { encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`codesign --remove-signature 失败（${result.status ?? result.signal}）：${result.stderr.trim()}`);
    return readFileSync(copy);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
export function verifyGodBuild(manifestPath, commit) {
  const build = JSON.parse(readFileSync(manifestPath, 'utf8')), root = dirname(manifestPath);
  if (build.revision !== commit || build.dirty !== false || build.appId !== 'dev.darwin.gateway' || build.platform !== process.platform || build.arch !== process.arch || !/^[a-f0-9]{64}$/.test(build.build)) throw new Error('god 构建身份与已审查提交不一致。');
  const hash = createHash('sha256'), entries = readdirSync(join(root, 'bin')).sort();
  if (!entries.length) throw new Error('god 运行包缺少代码。');
  for (const entry of entries) {
    const file = join(root, 'bin', entry);
    if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error('god 运行代码不是普通文件。');
    hash.update(entry).update(readFileSync(file));
  }
  const lockfile = join(root, 'package-lock.json'), launcher = resolve(root, '../../MacOS/darwin');
  for (const file of [lockfile, launcher]) {
    if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error('god 锁文件或启动器不是普通文件。');
  }
  hash.update(readFileSync(lockfile)).update(executableDigestBytes(launcher));
  if (build.buildFormat === 2) {
    for (const entry of ['index.html','app.js','app.css']) { const file=join(root,'ui',entry);if(!lstatSync(file).isFile()||lstatSync(file).isSymbolicLink())throw new Error('Darwin 界面不是普通文件。');hash.update(entry).update(readFileSync(file)); }
    const desktop=resolve(root,'../../MacOS/darwin-desktop');if(!lstatSync(desktop).isFile()||lstatSync(desktop).isSymbolicLink())throw new Error('Darwin 桌面程序无效。');hash.update(executableDigestBytes(desktop));
  } else if (build.buildFormat !== undefined) throw new Error('不支持的 Darwin 构建格式。');
  if (hash.digest('hex') !== build.build) throw new Error('god 实际运行包哈希与版本声明不一致。');
  return { ...build, treeHash: godApplicationDigest(resolve(root, '../../..')) };
}
export function godApplicationDigest(bundle) {
  bundle = realpathSync(bundle);
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024); let count = 0, total = 0;
  const visit = (path, name = '') => {
    if (++count > 50000) throw new Error('god 应用文件数超过核对预算。');
    const stat = lstatSync(path);
    hash.update(name + '\0');
    if (stat.isSymbolicLink()) {
      if (!within(bundle, realpathSync(path))) throw new Error('god 应用包含外部符号链接。');
      hash.update('link\0' + readlinkSync(path) + '\0');
    } else if (stat.isDirectory()) {
      hash.update('directory\0');
      for (const entry of readdirSync(path).sort()) visit(join(path, entry), name ? name + '/' + entry : entry);
    } else if (stat.isFile()) {
      if ((total += stat.size) > 4 * 1024 * 1024 * 1024) throw new Error('god 应用大小超过核对预算。');
      hash.update(`file\0${stat.mode & 0o777}\0${stat.size}\0`);
      const fd = openSync(path, 'r');
      try {
        let size, read = 0;
        while ((size = readSync(fd, buffer, 0, buffer.length, null))) {
          if ((read += size) > stat.size) throw new Error('god 应用文件在核对中变化。');
          hash.update(buffer.subarray(0, size));
        }
        if (read !== stat.size) throw new Error('god 应用文件在核对中变化。');
      }
      finally { closeSync(fd); }
    } else throw new Error('god 应用包含特殊文件。');
  };
  visit(bundle); return hash.digest('hex');
}
function verifyInstalledGod(request, recipe) {
  if (request.kind !== 'god') return;
  const unit = recipe.files.find(unit => basename(unit.from) === 'build.json');
  const source = verifyGodBuild(join(request.buildWorkspace, unit.from), request.commit), installed = verifyGodBuild(unit.to, request.commit);
  if (source.build !== installed.build || source.treeHash !== installed.treeHash) throw new Error('god 完整安装包与准备包不一致（含运行时及依赖）。');
}
export async function launchEvolutionInstaller(config, request) {
  if (!config.configPath) throw Object.assign(new Error('自动安装需要原配置文件路径。'), { submitted: false });
  const paths = releasePaths(config, request.id);
  if (existsSync(paths.request)) throw new Error('安装请求已存在，不重放。');
  try { writeReleaseJson(paths.request, { ...request, configPath: config.configPath }); }
  catch (error) { throw Object.assign(error, { submitted: false }); }
  const child = spawn(process.execPath, [fileURLToPath(new URL('./evolution-worker.mjs', import.meta.url)), paths.request],
    { cwd: request.workspace, detached: true, stdio: 'ignore', env: Object.fromEntries(Object.entries(process.env).filter(([key]) => ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'npm_config_prefix', 'NPM_CONFIG_PREFIX'].includes(key))) });
  await new Promise((resolve, reject) => { child.once('spawn', () => { try { setPriority(child.pid, 10); } catch (error) { if (error.code !== 'ESRCH') { reject(error); return; } } resolve(); }); child.once('error', error => reject(Object.assign(error, { submitted: false }))); });
  // Separate launch evidence cannot overwrite a fast worker's terminal receipt.
  writeReleaseJson(paths.launcher, { pid: child.pid, id: request.id }); child.unref();
  return { pid: child.pid, requestPath: paths.request };
}
function releaseContext(requestPath) {
  const request = readReleaseJson(requestPath);
  if (!request || typeof request.configPath !== 'string') throw new Error('缺少安装请求。');
  const config = loadConfig(request.configPath, {}, false), paths = releasePaths(config, request.id);
  if (realpathSync(requestPath) !== paths.request || request.digest !== policyDigest(config) || !evolutionSettings(config).enabled) throw new Error('安装配置或请求身份已变化。');
  const recipe = evolutionSettings(config).targets[request.kind];
  if (!recipe || recipe.root !== request.root) throw new Error('安装目标已变化。');
  assertCanonicalSource(recipe, request.sourceHead);
  validateEvolutionWorkspace(recipe, evolutionWorkspaces(config), request);
  validateEvolutionBuild(recipe, evolutionBuilds(config), request);
  if (fingerprint(artifactManifest(request.buildWorkspace, recipe)) !== fingerprint(request.manifest)) throw new Error('准备产物在审查后变化。');
  if (request.kind === 'god') {
    const manifests = recipe.files.filter(unit => basename(unit.from) === 'build.json');
    if (manifests.length !== 1) throw new Error('god 更新须核对唯一的 build.json 安装映射。');
    verifyGodBuild(join(request.buildWorkspace, manifests[0].from), request.commit);
    if (typeof GOD_BUNDLED !== 'undefined' && GOD_BUNDLED) {
      const canonical = path => { try { return realpathSync(path); } catch { return resolve(path); } };
      if (canonical(manifests[0].to) !== canonical(fileURLToPath(new URL('../build.json', import.meta.url)))) throw new Error('god 安装目标不是当前应用位置。');
    }
  }
  return { request, config, paths, recipe };
}
export async function inspectEvolutionInstallation(config, id) {
  const observed = releaseObservation(config, id);
  if (observed.alive !== false) throw new Error('原安装进程组仍存活或结束未确认，不能核定完成。');
  const { request, recipe } = releaseContext(observed.paths.request);
  const values = { workspace: request.buildWorkspace, commit: request.commit, project: recipe.root, release: observed.paths.dir };
  verifyInstalledArtifacts(request.manifest);
  verifyInstalledGod(request, recipe);
  for (const argv of recipe.health) await runEvolutionCommand(argv, { cwd: request.buildWorkspace, values, timeoutMs: evolutionSettings(config).commandTimeoutMs });
  verifyInstalledArtifacts(request.manifest);
  releaseContext(observed.paths.request);
  return request;
}
export async function executeEvolutionInstallation(requestPath) {
  const initial = releaseContext(requestPath), { request, paths } = initial;
  // Admission is durable before the first external effect, and cannot be reacquired.
  writeFileSync(paths.admission, String(process.pid), { flag: 'wx', mode: 0o600 });
  writeReleaseJson(paths.receipt, { id: request.id, state: 'installing', pid: process.pid, commit: request.commit });
  const values = { workspace: request.buildWorkspace, commit: request.commit, project: initial.recipe.root, release: paths.dir }, checks = [];
  let effectsStarted = false;
  const commands = async list => {
    for (const argv of list) {
      const current = releaseContext(requestPath);
      if (argv.length === 1 && argv[0] === 'god:copy') checks.push(copyEvolutionArtifacts(request, paths, writeReleaseJson, readReleaseJson));
      else if (argv.length === 1 && argv[0] === 'god:restore') checks.push(restoreEvolutionArtifacts(request, paths, writeReleaseJson, readReleaseJson));
      else checks.push(await runEvolutionCommand(argv, { cwd: request.buildWorkspace, values, timeoutMs: evolutionSettings(current.config).commandTimeoutMs, grouped: true }));
    }
  };
  try {
    verifyInstalledArtifacts(request.expectedInstalled ?? []);
    effectsStarted = true;
    await commands(initial.recipe.install);
    verifyInstalledArtifacts(request.manifest);
    await commands(initial.recipe.health);
    verifyInstalledArtifacts(request.manifest); verifyInstalledGod(request, initial.recipe); releaseContext(requestPath);
    writeReleaseJson(paths.receipt, { id: request.id, state: 'installed', pid: process.pid, commit: request.commit, checks, finishedAt: Date.now() });
  } catch (error) {
    let rollback = null;
    try {
      if (effectsStarted && releaseContext(requestPath).recipe.rollback.length) {
        await commands(initial.recipe.rollback);
        verifyInstalledArtifacts(request.expectedInstalled ?? []);
        rollback = 'completed';
      }
    }
    catch (rollbackError) { rollback = safeError(rollbackError); }
    writeReleaseJson(paths.receipt, { id: request.id, state: !effectsStarted || rollback === 'completed' ? 'failed' : 'unknown', pid: process.pid,
      commit: request.commit, error: safeError(error), rollback, checks, finishedAt: Date.now() });
  }
}
