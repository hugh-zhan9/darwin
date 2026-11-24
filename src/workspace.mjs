import { createHash } from 'node:crypto';
import { constants, lstatSync, opendirSync, openSync, closeSync, fstatSync, readSync, readlinkSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, isAbsolute, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

const MAX_FILE = 1024 * 1024, MAX_TOTAL = 32 * MAX_FILE, MAX_FILES = 4000;
const digest = value => createHash('sha256').update(value).digest('hex');
const sensitive = path => path.split('/').some(name => /^(?:\.npmrc|\.yarnrc(?:\.yml)?|\.pypirc|\.netrc|\.aws|\.ssh|\.kube|\.docker|\.credentials|auth\.json)$/i.test(name) || /^\.?env(?:\.|$)|^(?:config\.json|credentials?(?:\..*)?|secrets?(?:\..*)?)$/i.test(name) || /\.(pem|key|p12|pfx)$/i.test(name));
// Shared with native execution evidence; snapshot identity and legacy diff rules stay unchanged.
export const isSensitiveWorkspacePath = sensitive;
function textValidator(expectedHash) {
  const decoder = new TextDecoder('utf-8', {fatal: true}), hasher = createHash('sha256'); let total = 0;
  return {
    write(part) {
      total += part.length;
      if (total > MAX_TOTAL) throw new Error('完整审查材料超过 32 MiB 读取预算。');
      if (part.includes(0)) throw new Error('完整审查材料包含二进制内容。');
      decoder.decode(part, {stream: true}); hasher.update(part);
    },
    finish() {
      decoder.decode();
      if (hasher.digest('hex') !== expectedHash) throw new Error('完整审查材料与快照哈希不匹配。');
    },
  };
}
export function validateWorkspaceText(bytes, expectedHash) {
  const validator = textValidator(expectedHash);
  for (let offset = 0; offset < bytes.length; offset += 65536) validator.write(bytes.subarray(offset, offset + 65536));
  validator.finish();
}
export function validateWorkspaceTextFile(path, expectedHash) {
  const initial = lstatSync(path), fields = ['dev', 'ino', 'mode', 'size', 'mtimeMs', 'ctimeMs'];
  if (!initial.isFile() || initial.size > MAX_TOTAL || realpathSync(path) !== path) throw new Error('完整审查材料当前文件身份无效。');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || fields.some(field => before[field] !== initial[field])) throw new Error('完整审查材料打开期间身份变化。');
    const validator = textValidator(expectedHash), buffer = Buffer.allocUnsafe(65536); let length = 0;
    for (let count; (count = readSync(fd, buffer, 0, buffer.length, null)) > 0;) { length += count; validator.write(buffer.subarray(0, count)); }
    validator.finish();
    const after = fstatSync(fd), current = lstatSync(path);
    if (length !== before.size || fields.some(field => before[field] !== after[field] || after[field] !== current[field]) || realpathSync(path) !== path) throw new Error('完整审查材料读取期间文件或路径已变化。');
  } finally { closeSync(fd); }
}
function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', cwd, ...args], { maxBuffer: 2 * MAX_FILE, timeout: 10000 });
  if (result.error) throw new Error('无法查询项目版本文件。');
  return { ...result, stdout: new TextDecoder('utf-8', { fatal: true }).decode(result.stdout) };
}
function gitAncestor(root) {
  for (let parent = root;; parent = dirname(parent)) {
    const marker = join(parent, '.git');
    let stat;
    try { stat = lstatSync(marker); }
    catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Git 项目标志无法检查，不能确认审查范围。');
    }
    if (stat) {
      // A selected root's marker, gitfile, symlink or nonempty metadata directory
      // may be a real or damaged repository. Never silently broaden to a raw scan.
      if (parent === root || !stat.isDirectory()) return parent;
      try {
        const dir = opendirSync(marker);
        try { if (dir.readSync()) return parent; }
        finally { dir.closeSync(); }
      } catch {
        throw new Error('Git 项目标志无法检查，不能确认审查范围。');
      }
      // A readable, empty ancestor placeholder has no repository metadata.
    }
    if (dirname(parent) === parent) return null;
  }
}
function listing(root) {
  const expectedRoot = gitAncestor(root);
  if (expectedRoot) {
    const detected = git(root, ['rev-parse', '--show-toplevel']);
    if (detected.status !== 0 || detected.stdout.replace(/\n$/, '') !== expectedRoot)
      throw new Error('Git 文件清单查询失败，不能确认审查范围。');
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
function capture(root, includeBytes = false) {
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
    if (!stat.isFile()) throw new Error(`文件无法完整快照：${JSON.stringify(path)}（仅支持普通文件）。`);
    if(stat.size>MAX_TOTAL-total)throw new Error('项目快照超过 32 MiB 总容量限制。');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd);
      if (!before.isFile() || before.dev !== stat.dev || before.ino !== stat.ino || before.size > MAX_TOTAL-total) throw new Error('快照期间文件身份变化。');
      const hasher=createHash('sha256'),buffer=Buffer.allocUnsafe(64*1024),parts=[];
      const keepText=before.size<=MAX_FILE&&!sensitive(path);let length=0;
      for(let count;(count=readSync(fd,buffer,0,buffer.length,null))>0;){
        length+=count;total+=count;
        if(total>MAX_TOTAL)throw new Error('项目快照超过 32 MiB 总容量限制。');
        hasher.update(buffer.subarray(0,count));
        if(keepText&&length<=MAX_FILE)parts.push(Buffer.from(buffer.subarray(0,count)));
      }
      const after=fstatSync(fd),current=lstatSync(file);
      if(realpathSync(file)!==file||current.dev!==after.dev||current.ino!==after.ino)throw new Error('快照期间路径身份变化。');
      if(length!==before.size||before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs||before.mode!==after.mode)throw new Error('快照期间文件变化。');
      let text, rawBytes;
      if(keepText&&length<=MAX_FILE){const bytes=Buffer.concat(parts);try{if(!bytes.includes(0))text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);if(text!==undefined&&includeBytes)rawBytes=bytes.toString('base64');}catch{/* Binary content remains hashed. */}}
      return {path,kind:'file',mode,hash:hasher.digest('hex'),...(length>MAX_FILE?{textOmitted:'large_file'}:{}),...(text!==undefined?{text}:{}),...(rawBytes!==undefined?{bytes:rawBytes}:{})};
    } finally { closeSync(fd); }
  });
  const id = digest(JSON.stringify(files.map(({ text, bytes, ...identity }) => identity)));
  return { id, scope, files };
}
export function workspaceSnapshot(cwd, { includeBytes = false } = {}) {
  const root = realpathSync(cwd), first = capture(root, includeBytes), second = capture(root, includeBytes);
  if (first.id !== second.id || first.scope !== second.scope) throw new Error('快照期间项目内容变化，请确认其他写入已结束。');
  return second;
}
export function workspaceChanges(before, after) {
  const previous = new Map(before.files.map(file => [file.path, file]));
  const current = new Map(after.files.map(file => [file.path, file]));
  const result = [];
  for (const path of [...new Set([...previous.keys(), ...current.keys()])].sort()) {
    const old = previous.get(path), next = current.get(path);
    if (old?.kind === next?.kind && old?.hash === next?.hash && old?.mode === next?.mode && old?.text === next?.text && old?.textOmitted === next?.textOmitted) continue;
    if([old,next].some(file=>file?.textOmitted==='large_file'))throw new Error(`大文件发生变更，尚未取得完整审查材料：${JSON.stringify(path)}（超过 1 MiB）。请拆分变更或提供可完整审查的材料，不能跳过校验。`);
    if ([old, next].some(file => file && file.kind !== 'missing' && (file.kind !== 'file' || file.text === undefined))) throw new Error(`变更包含无法完整审查的链接、敏感或二进制文件：${JSON.stringify(path)}。`);
    result.push({ path, before: old?.kind === 'file' ? { mode: old.mode, text: old.text } : null, after: next?.kind === 'file' ? { mode: next.mode, text: next.text } : null });
  }
  const text = JSON.stringify({ scope: after.scope, baseline: before.id, snapshotId: after.id, changes: result });
  if (Buffer.byteLength(text) > MAX_FILE) throw new Error('完整变更材料超过 1 MiB，需缩小变更后重新审查。');
  return text;
}
