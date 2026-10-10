import { createHash } from 'node:crypto';
import { constants, existsSync, lstatSync, openSync, closeSync, fstatSync, readFileSync, readlinkSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, isAbsolute, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

const MAX_FILE = 1024 * 1024, MAX_TOTAL = 32 * MAX_FILE, MAX_FILES = 4000;
const digest = value => createHash('sha256').update(value).digest('hex');
const sensitive = path => path.split('/').some(name => /^(?:\.npmrc|\.yarnrc(?:\.yml)?|\.pypirc|\.netrc|\.aws|\.ssh|\.kube|\.docker|\.credentials|auth\.json)$/i.test(name) || /^\.?env(?:\.|$)|^(?:config\.json|credentials?(?:\..*)?|secrets?(?:\..*)?)$/i.test(name) || /\.(pem|key|p12|pfx)$/i.test(name));
function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', cwd, ...args], { maxBuffer: 2 * MAX_FILE, timeout: 10000 });
  if (result.error) throw new Error('无法查询项目版本文件。');
  return { ...result, stdout: new TextDecoder('utf-8', { fatal: true }).decode(result.stdout) };
}
function listing(root) {
  let parent = root, inGit = false;
  while (true) { if (existsSync(join(parent, '.git'))) { inGit = true; break; } const next = dirname(parent); if (next === parent) break; parent = next; }
  if (inGit) {
    const result = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    if (result.status !== 0) throw new Error('Git 文件清单查询失败，不能确认审查范围。');
    return { scope: 'Git 项目：所有受跟踪及未忽略文件（忽略产物不在版本结论内）', paths: [...new Set(result.stdout.split('\0').filter(Boolean))].sort() };
  }
  const paths = []; let visited = 0;
  const walk = (dir, depth = 0) => {
    if (depth > 32) throw new Error('项目目录层级超过快照限制。');
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (++visited > 8000) throw new Error('项目目录项超过快照限制。');
      if (entry.name === '.git') continue;
      const file = join(dir, entry.name);
      if (entry.isDirectory()) walk(file, depth + 1); else paths.push(relative(root, file));
      if (paths.length > MAX_FILES) throw new Error('项目超过 4000 文件的审查快照限制。');
    }
  };
  walk(root); return { scope: '非 Git 项目：目录内全部文件（不含 .git 内部文件）', paths: paths.sort() };
}
function capture(root) {
  const { scope, paths } = listing(root);
  if (paths.length > MAX_FILES) throw new Error('项目超过 4000 文件的审查快照限制。');
  let total = 0;
  const files = paths.map(path => {
    if (!path || isAbsolute(path) || path.includes('\0') || path.split('/').some(part => part === '..' || part === '.git')) throw new Error('版本清单含越界路径。');
    const parts = path.split('/'); let parent = root;
    for (const part of parts.slice(0, -1)) { parent = join(parent, part); try { if (lstatSync(parent).isSymbolicLink()) throw new Error('版本路径祖先不能是符号链接。'); } catch (error) { if (error.code === 'ENOENT') return { path, kind: 'missing' }; throw error; } }
    const file = join(root, path);
    let stat; try { stat = lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return { path, kind: 'missing' }; throw error; }
    const mode = stat.mode & 0o777;
    if (stat.isSymbolicLink()) return { path, kind: 'link', mode, hash: digest(readlinkSync(file)) };
    if (!stat.isFile() || stat.size > MAX_FILE) throw new Error(`文件无法完整快照：${JSON.stringify(path)}（仅支持不超过 1 MiB 的普通文件）。`);
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd);
      if (!before.isFile() || before.dev !== stat.dev || before.ino !== stat.ino || before.size > MAX_FILE) throw new Error('快照期间文件身份变化。');
      const bytes = readFileSync(fd), after = fstatSync(fd);
      if (realpathSync(file) !== file) throw new Error('快照期间路径身份变化。');
      total += bytes.length;
      if (total > MAX_TOTAL || bytes.length > MAX_FILE) throw new Error('项目快照超过容量限制。');
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.mode !== after.mode) throw new Error('快照期间文件变化。');
      let text;
      try { if (!sensitive(path) && !bytes.includes(0)) text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* Binary bytes stay hashed, never presented as text evidence. */ }
      return { path, kind: 'file', mode, hash: digest(bytes), ...(text !== undefined ? { text } : {}) };
    } finally { closeSync(fd); }
  });
  const id = digest(JSON.stringify(files.map(({ text, ...identity }) => identity)));
  return { id, scope, files };
}
export function workspaceSnapshot(cwd) {
  const root = realpathSync(cwd), first = capture(root), second = capture(root);
  if (first.id !== second.id || first.scope !== second.scope) throw new Error('快照期间项目内容变化，请确认其他写入已结束。');
  return second;
}
export function workspaceChanges(before, after) {
  const previous = new Map(before.files.map(file => [file.path, file]));
  const current = new Map(after.files.map(file => [file.path, file]));
  const result = [];
  for (const path of [...new Set([...previous.keys(), ...current.keys()])].sort()) {
    const old = previous.get(path), next = current.get(path);
    if (JSON.stringify(old) === JSON.stringify(next)) continue;
    if ([old, next].some(file => file && file.kind !== 'missing' && (file.kind !== 'file' || file.text === undefined))) throw new Error(`变更包含无法完整审查的链接、敏感或二进制文件：${JSON.stringify(path)}。`);
    result.push({ path, before: old?.kind === 'file' ? { mode: old.mode, text: old.text } : null, after: next?.kind === 'file' ? { mode: next.mode, text: next.text } : null });
  }
  const text = JSON.stringify({ scope: after.scope, baseline: before.id, snapshotId: after.id, changes: result });
  if (Buffer.byteLength(text) > MAX_FILE) throw new Error('完整变更材料超过 1 MiB，需缩小变更后重新审查。');
  return text;
}
