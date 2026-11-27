import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, readlinkSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { fingerprint, relativeFile, within } from './evolution-policy.mjs';
import { workspaceSnapshot } from './workspace.mjs';
import { randomUUID } from 'node:crypto';
import { safeError } from './diagnostics.mjs';

export function evolutionGit(root, args, binary = false, preserveHooks = false) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const hooks = args[0] === 'commit' || preserveHooks ? [] : ['-c', 'core.hooksPath=/dev/null'];
  const result = spawnSync('git', ['--literal-pathspecs', ...hooks, '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', root, ...args],
    { encoding: binary ? null : 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024, env: { ...env, GIT_TERMINAL_PROMPT: '0' } });
  if (result.error || result.status !== 0) throw new Error(`自迭代 Git 操作失败（${args[0]}）：${result.error?.code ?? result.status}。`);
  return binary || args.includes('-z') ? result.stdout : result.stdout.trim();
}
export function createEvolutionWorkspace(root, parent, id, previous) {
  if (!/^[a-f0-9]{32,64}$/.test(id)) throw new Error('自迭代工作副本身份无效。');
  root = realpathSync(root);
  if (evolutionGit(root, ['rev-parse', '--show-toplevel']) !== root) throw new Error('自迭代目标须为 Git 根目录。');
  const sourceHead = evolutionGit(root, ['rev-parse', 'HEAD']);
  if (evolutionGit(root, ['status', '--porcelain', '--untracked-files=no'])) throw new Error('目标存在已跟踪的未提交改动，未创建工作副本。');
  let base = sourceHead;
  if (previous?.commit) {
    if (previous.sourceHead === sourceHead) base = previous.commit;
    else if (evolutionGit(root, ['merge-base', previous.commit, sourceHead]) !== previous.commit) throw new Error('源码主线与已安装版本分叉，未自动合并。');
  }
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const workspace = join(realpathSync(parent), id), branch = `god-evolution/${id}`;
  if (existsSync(workspace)) throw new Error('自迭代工作副本已存在，不重放创建。');
  evolutionGit(root, ['worktree', 'add', '-b', branch, workspace, base]);
  return { workspace: realpathSync(workspace), branch, base, sourceHead, commitChecks: captureCommitChecks(workspace) };
}
export function captureCommitChecks(workspace) {
  const path = resolve(workspace, evolutionGit(workspace, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'], false, true));
  const configurationHash = fingerprint(evolutionGit(workspace, ['config', '--null', '--list', '--show-origin'], true, true));
  const files = [], seen = new Set(); let bytes = 0;
  function collect(file, name = '', depth = 0) {
    if (depth > 12 || files.length > 1024) throw new Error('提交钩子目录超过核对预算。');
    let stat; try { stat = lstatSync(file); } catch (error) { if (error.code === 'ENOENT') { files.push({ name, absent: true }); return; } throw error; }
    if (stat.isSymbolicLink()) {
      files.push({ name, link: readlinkSync(file) });
      try { const target = realpathSync(file); collect(target, name + '@target', depth + 1); }
      catch (error) { if (error.code === 'ENOENT') files.push({ name, dangling: true }); else throw error; }
    } else if (stat.isDirectory()) {
      const canonical = realpathSync(file);
      if (seen.has(canonical)) { files.push({ name, cycle: canonical }); return; }
      seen.add(canonical);
      for (const entry of readdirSync(file).sort()) collect(join(file, entry), name ? name + '/' + entry : entry, depth + 1);
    } else if (stat.isFile()) {
      if ((bytes += stat.size) > 16 * 1024 * 1024) throw new Error('提交钩子内容超过核对预算。');
      files.push({ name, hash: fingerprint(readFileSync(file)), mode: stat.mode & 0o777 });
    } else if (name) throw new Error('提交钩子不能包含特殊设备文件。');
    // A root /dev/null is the owner's explicit hooks-disabled configuration.
  }
  collect(path);
  return { path, configurationHash, files };
}
export function validateEvolutionWorkspace(recipe, parent, row) {
  if (!row.workspace || !within(realpathSync(parent), row.workspace) || resolve(parent, row.id) !== row.workspace || realpathSync(row.workspace) !== row.workspace) throw new Error('自迭代工作副本不属于本次候选。');
  const common = path => realpathSync(evolutionGit(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  if (common(recipe.root) !== common(row.workspace) || evolutionGit(row.workspace, ['symbolic-ref', '--short', 'HEAD']) !== `god-evolution/${row.id}`) throw new Error('自迭代 Git 目标或分支已变化。');
  return row.workspace;
}
export function assertEvolutionVersion(workspace, expectedHead, snapshotId) {
  const snapshot = evolutionGit(workspace, ['rev-parse', 'HEAD']) === expectedHead && workspaceSnapshot(workspace);
  if (!snapshot || snapshot.id !== snapshotId) throw new Error('自迭代源码或提交版本已变化，验证结论失效。');
  return snapshot;
}
export function assertCanonicalSource(recipe, head) {
  if (!head || evolutionGit(recipe.root, ['rev-parse', 'HEAD']) !== head || evolutionGit(recipe.root, ['status', '--porcelain', '--untracked-files=no'])) throw new Error('原项目提交或用户工作已变化，未安装旧基线。');
  const inputs = [...new Set(recipe.files.flatMap(unit => unit.inputs))];
  const untracked = evolutionGit(recipe.root, ['ls-files', '--others', '-z', '--', ...inputs]).split('\0').filter(Boolean);
  if (untracked.some(path => basename(path) !== '.DS_Store' && recipe.files.some(unit => unit.inputs.some(prefix => path === prefix || path.startsWith(prefix + '/'))))) throw new Error('原项目出现未提交的功能输入，未覆盖其运行版本。');
}
export function createEvolutionBuild(root, parent, id, commit) {
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const buildId = id + '-' + randomUUID(), buildWorkspace = join(realpathSync(parent), buildId);
  evolutionGit(root, ['worktree', 'add', '--detach', buildWorkspace, commit]);
  return { buildId, buildWorkspace: realpathSync(buildWorkspace) };
}
export function validateEvolutionBuild(recipe, parent, row) {
  if (!new RegExp('^' + row.id + '-[a-f0-9-]{36}$').test(row.buildId ?? '') || resolve(parent, row.buildId) !== row.buildWorkspace || realpathSync(row.buildWorkspace) !== row.buildWorkspace) throw new Error('构建目录不属于本次候选。');
  const common = path => realpathSync(evolutionGit(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  if (common(recipe.root) !== common(row.buildWorkspace) || evolutionGit(row.buildWorkspace, ['rev-parse', '--abbrev-ref', 'HEAD']) !== 'HEAD') throw new Error('构建目录的 Git 身份已变化。');
  assertEvolutionVersion(row.buildWorkspace, row.commit, row.snapshotId);
  return row.buildWorkspace;
}
export function evolutionChanges(workspace, base) {
  const tracked = evolutionGit(workspace, ['diff', '--name-only', '-z', base]).split('\0').filter(Boolean);
  const untracked = evolutionGit(workspace, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  return [...new Set([...tracked, ...untracked])].map(relativeFile);
}
const covered = (prefix, file) => file === prefix || file.startsWith(prefix + '/');
export function assertInstallationCoverage(recipe, changed) {
  const inputs = recipe.files.flatMap(file => file.inputs);
  const missing = changed.filter(file => ![...inputs, ...recipe.sourceOnly].some(prefix => covered(prefix, file)));
  if (missing.length) throw new Error('改动没有完整安装映射：' + missing.slice(0, 10).join(', '));
}
function normalizedEvolutionTree(workspace, { files } = workspaceSnapshot(workspace)) {
  return fingerprint(files.filter(file => file.kind !== 'missing').map(({ text, bytes, ...identity }) => identity));
}
export function commitEvolution(workspace, base, snapshotId, title, commitChecks) {
  const reviewed = assertEvolutionVersion(workspace, base, snapshotId);
  const beforeTree = normalizedEvolutionTree(workspace, reviewed);
  if (!commitChecks || fingerprint(captureCommitChecks(workspace)) !== fingerprint(commitChecks)) throw new Error('提交检查配置在执行期间变化，未跳过或执行新钩子。');
  if (evolutionGit(workspace, ['diff', '--cached', '--name-only'])) throw new Error('执行者修改了暂存区，未自动提交。');
  const changed = evolutionChanges(workspace, base);
  if (!changed.length) throw new Error('自迭代没有源码改动，未创建空提交。');
  evolutionGit(workspace, ['diff', '--check']);
  evolutionGit(workspace, ['add', '--all', '--', ...changed]);
  if (normalizedEvolutionTree(workspace) !== beforeTree || evolutionGit(workspace, ['rev-parse', 'HEAD']) !== base) throw new Error('自迭代源码或提交版本已变化，验证结论失效。');
  evolutionGit(workspace, ['commit', '-m', `evolution: ${safeError(title).replace(/[\r\n]/g, ' ').slice(0, 120)}`]);
  const commit = evolutionGit(workspace, ['rev-parse', 'HEAD']);
  if (normalizedEvolutionTree(workspace) !== beforeTree || evolutionGit(workspace, ['status', '--porcelain']) ||
      evolutionGit(workspace, ['rev-parse', commit + '^']) !== base || evolutionGit(workspace, ['rev-parse', 'HEAD']) !== commit) throw new Error('自迭代源码或提交版本已变化，验证结论失效。');
  if (fingerprint(captureCommitChecks(workspace)) !== fingerprint(commitChecks)) throw new Error('提交钩子或配置已变化，未进入安装。');
  return commit;
}
function walkFiles(root, relative = '') {
  const path = relative ? join(root, relative) : root, stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error('准备产物不能包含符号链接。');
  if (stat.isFile()) {
    if (stat.size > 256 * 1024 * 1024) throw new Error('单个准备产物超过核对预算。');
    return [{ path, relative, hash: fingerprint(readFileSync(path)), size: stat.size, mode: stat.mode & 0o777 }];
  }
  if (!stat.isDirectory()) throw new Error('准备产物不是普通文件或目录。');
  return readdirSync(path).sort().flatMap(name => walkFiles(root, relative ? relative + '/' + name : name));
}
function blockFile(path, block, installed = false) {
  let content = readFileSync(path, 'utf8');
  if (installed) {
    const expression = new RegExp(`<!-- loopx:managed:block ${block} -->([\\s\\S]*?)<!-- /loopx:managed:block ${block} -->`, 'g');
    const matches = [...content.matchAll(expression)];
    if (matches.length !== 1) throw new Error('托管文档块缺失或重复。');
    content = matches[0][1];
  }
  const bytes = Buffer.from(content.trim());
  return { relative: '', hash: fingerprint(bytes), size: bytes.length, mode: 0 };
}
export function artifactManifest(workspace, recipe) {
  let count = 0, total = 0;
  return recipe.files.map(unit => {
    const source = resolve(workspace, unit.from);
    if (!within(workspace, source) || realpathSync(source) !== source) throw new Error('准备产物路径越界或含符号链接。');
    const directory = statSync(source).isDirectory();
    if (unit.block) {
      if (directory) throw new Error('托管文档块必须来自一个普通文件。');
      return { from: unit.from, to: unit.to, block: unit.block, directory: false, files: [blockFile(source, unit.block)] };
    }
    const files = walkFiles(source).map(({ relative, hash, size, mode }) => {
      if (++count > 10000 || (total += size) > 1024 * 1024 * 1024) throw new Error('准备产物超过核对预算。');
      return { relative, hash, size, mode };
    });
    if (!files.length) throw new Error('准备产物为空。');
    return { from: unit.from, to: unit.to, directory, files };
  });
}
export function verifyInstalledArtifacts(manifest) {
  for (const unit of manifest) {
    if (unit.absent) {
      try { lstatSync(unit.to); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      throw new Error('原本缺失的安装目标已有新文件，未覆盖：' + unit.to);
    }
    // A configured launcher/directory may itself be a symlink (governed skill installs).
    const target = realpathSync(unit.to);
    const files = unit.block ? [blockFile(target, unit.block, true)] : walkFiles(target).map(({ relative, hash, size, mode }) => ({ relative, hash, size, mode }));
    if (statSync(target).isDirectory() !== unit.directory || fingerprint(files) !== fingerprint(unit.files)) throw new Error('实际安装内容与完整准备产物不一致：' + unit.to);
  }
}
export function assertInstalledBaseline(workspace, base, recipe, previous = []) {
  const expected = [];
  for (const unit of recipe.files) {
    let present = true;
    try { lstatSync(unit.to); } catch (error) { if (error.code !== 'ENOENT') throw error; present = false; }
    if (!present) { expected.push({ from: unit.from, to: unit.to, absent: true }); continue; }
    let baseline = previous.find(item => item.from === unit.from && item.to === unit.to && item.block === unit.block);
    if (!baseline) {
      const entries = evolutionGit(workspace, ['ls-tree', '-r', '-z', base, '--', unit.from]).split('\0').filter(Boolean).map(line => {
        const [metadata, path] = line.split('\t'), [mode, type, blob] = metadata.split(' ');
        if (type !== 'blob' || mode === '120000') throw new Error('安装基线不能包含符号链接。');
        return { path, blob, mode: parseInt(mode, 8) & 0o777 };
      });
      // Generated binaries have no Git source blob; explicit owner recipes own them.
      if (!entries.length) {
        if (evolutionGit(workspace, ['ls-tree', '-r', '-z', 'HEAD', '--', unit.from])) throw new Error('新的源码安装单元已被未知文件占用，未覆盖：' + unit.to);
        const actual = realpathSync(unit.to);
        expected.push({ from: unit.from, to: unit.to, directory: statSync(actual).isDirectory(), files: walkFiles(actual).map(({ relative, hash, size, mode }) => ({ relative, hash, size, mode })) });
        continue;
      }
      const directory = !(entries.length === 1 && entries[0].path === unit.from);
      baseline = { from: unit.from, to: unit.to, directory, ...(unit.block ? { block: unit.block } : {}), files: entries.map(entry => {
        const bytes = evolutionGit(workspace, ['cat-file', 'blob', entry.blob], true);
        if (unit.block) { const body = Buffer.from(bytes.toString('utf8').trim()); return { relative: '', hash: fingerprint(body), size: body.length, mode: 0 }; }
        return { relative: directory ? entry.path.slice(unit.from.length + 1) : '', hash: fingerprint(bytes), size: bytes.length, mode: entry.mode };
      }) };
    }
    try { verifyInstalledArtifacts([baseline]); } catch { throw new Error('安装目标有定制、漂移或未知版本，未覆盖：' + unit.to); }
    expected.push(baseline);
  }
  return expected;
}
