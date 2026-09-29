import { constants, openSync, closeSync, readSync, fstatSync, lstatSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';

export const MAX_FILE_BYTES = 30_000_000;
export const MAX_FILES = 5;
const sensitive = name => name.startsWith('.') || /^(?:config\.json|credentials?(?:\..*)?|secrets?(?:\..*)?)$/i.test(name) || /\.(?:env|pem|key|p12|pfx)$/i.test(name);

export function fileInstructions(token) {
  return `附件交付约定（仅本次飞书输入有效）：当用户要求导出或交付文件时，完成文件后将它作为附件回复，不只给本机路径。将交付文件保存到当前项目内的普通目录（例如 exports/），不要使用隐藏目录、敏感配置、符号链接或硬链接。每轮最多 ${MAX_FILES} 个文件，单个必须非空且不超过 ${MAX_FILE_BYTES} 字节。不要上传与任务无关的改动文件。每个交付文件在回复中单独写以下代码块，将 path 替换为真实的项目相对路径：\n\n\`\`\`god-file\n${JSON.stringify({ token, path: 'exports/报告.xlsx' })}\n\`\`\`\n\n网关会将声明转换为原聊天的文件附件。只有确实要交付且已经写完的文件才输出声明，不要复述示例。普通路径和 Markdown 链接不会上传，正文保留简短文件说明；不要在网关确认前声称附件已送达。`;
}

// Only top-level fenced declarations are executable. A quoted example or a
// nested code block stays ordinary text; paths/links are never heuristically scraped.
export function extractFiles(text) {
  const lines = String(text ?? '').split('\n'), output = [], files = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(`{3,}|~{3,})([^\r]*)\r?$/.exec(lines[i]);
    if (!open) { output.push(lines[i]); continue; }
    let end = i + 1;
    const close = new RegExp(`^ {0,3}${open[1][0]}{${open[1].length},}\\s*$`);
    while (end < lines.length && !close.test(lines[end])) end++;
    const block = lines.slice(i, Math.min(end + 1, lines.length));
    if (open[1] === '```' && open[2].trim() === 'god-file' && end < lines.length) {
      try {
        const value = JSON.parse(lines.slice(i + 1, end).join('\n'));
        if (!value || Array.isArray(value) || Object.keys(value).length !== 2 || typeof value.path !== 'string' || !/^[a-f0-9]{32}$/.test(value.token)) throw new Error();
        files.push(value);
      } catch { output.push('附件声明格式无效，未发送文件。'); }
    } else output.push(...block);
    i = end;
  }
  return { text: output.join('\n').trim(), files };
}

export function filePath(path) {
  if (typeof path !== 'string' || !path || path.length > 1024 || isAbsolute(path) || /[\\\x00-\x1f\x7f]/.test(path)) throw new Error('附件只允许项目内普通文件的相对路径。');
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || sensitive(part))) throw new Error('附件路径包含隐藏、敏感或越界组件。');
  if (Buffer.byteLength(basename(path)) > 240) throw new Error('附件文件名过长。');
  return parts.join('/');
}
const identity = (a, b) => a.dev === b.dev && a.ino === b.ino;
const stable = (a, b) => identity(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

export function snapshotFile(cwd, input) {
  const path = filePath(input), root = realpathSync(cwd), parts = path.split('/');
  let full = root;
  const chain = [{ path: root, stat: lstatSync(root) }];
  for (const part of parts) {
    full = join(full, part);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error('附件不允许符号链接。');
    chain.push({ path: full, stat });
  }
  const expected = chain.at(-1).stat;
  if (!expected.isFile() || expected.nlink !== 1) throw new Error('附件必须是无硬链接的普通文件。');
  if (expected.size < 1 || expected.size > MAX_FILE_BYTES) throw new Error(`附件必须非空且不超过 ${MAX_FILE_BYTES} 字节。`);
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!stable(before, expected) || !before.isFile() || before.nlink !== 1) throw new Error('附件在读取前发生变化。');
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error('附件尚未写完或读取期间发生变化。');
      offset += count;
    }
    if (!stable(before, fstatSync(fd))) throw new Error('附件读取期间发生变化。');
    for (const entry of chain) {
      const now = lstatSync(entry.path);
      if (now.isSymbolicLink() || !identity(entry.stat, now)) throw new Error('附件路径读取期间发生变化。');
    }
    const rel = relative(root, realpathSync(full));
    if (rel !== path.split('/').join(sep)) throw new Error('附件路径已改变。');
    return { name: basename(full), bytes };
  } finally { closeSync(fd); }
}
