import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const historyHeading = '历史知识只读参考，以当前代码和需求文档为准。';
const oneLine = value => String(value).replace(/\s+/g, ' ').trim();

export function safeSlug(value, fallback = 'default') {
  const slug = String(value ?? '').trim() || String(fallback ?? '').trim() || 'default';
  return Array.from(slug.replace(/[^\p{L}\p{N}_-]+/gu, '-')).slice(0, 64).join('');
}

export function defaultKnowledgeRoot(stateDir, projectId, watchKey) {
  return join(stateDir, 'knowledge', safeSlug(projectId), safeSlug(watchKey));
}

async function statIfPresent(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function ensureDirectory(path) {
  await mkdir(path, { recursive: true });
  if (!(await lstat(path)).isDirectory()) throw new Error(`知识库目录无效：${path}`);
}

async function writeMarkdown(path, content) {
  const tempPath = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, content, { flag: 'wx' });
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

async function* markdownFiles(root, dir = root, recursive = false) {
  if (!(await statIfPresent(dir))?.isDirectory()) return;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && recursive) yield* markdownFiles(root, path, true);
    if (!entry.isFile() || extname(entry.name) !== '.md') continue;
    const info = await statIfPresent(path);
    if (info?.isFile()) yield { path: relative(root, path), size: info.size, updatedAt: info.mtimeMs };
  }
}

export class KnowledgeBase {
  constructor({ config, memory = null, now = Date.now, log = console.error } = {}) {
    Object.assign(this, { config, memory, now, log });
  }

  resolveRoot(watch) {
    const custom = watch.knowledge?.markdown?.rootPath?.trim();
    if (!custom) return defaultKnowledgeRoot(this.config.stateDir, watch.projectId, watch.slug || watch.id);
    const path = custom.startsWith('~/') ? join(homedir(), custom.slice(2)) : custom;
    if (!isAbsolute(path) || path.includes('\0')) throw new Error('知识库根目录必须为不含空字符的绝对路径。');
    return resolve(path);
  }

  async syncRequirementDocs(watch, referenceDocs = []) {
    if (watch.knowledge?.markdown?.enabled === false) return { synced: 0, root: null };
    const root = this.resolveRoot(watch);
    const dir = join(root, 'requirements');
    await ensureDirectory(root);
    await ensureDirectory(dir);
    const files = [];
    for (const doc of referenceDocs) {
      if (!['read', 'ok', 'partial'].includes(doc.status) || !doc.markdown) continue;
      const title = doc.title || doc.docId;
      const file = join('requirements', `${safeSlug(title)}.md`);
      const path = join(root, file);
      const digest = `digest: ${JSON.stringify(doc.digest ?? null)}`;
      if (doc.digest != null && (await statIfPresent(path))?.isFile()) {
        const header = (await readFile(path, 'utf8')).split('\n', 5);
        if (header[0] === '---' && header[3] === digest && header[4]?.startsWith('syncedAt: ')) continue;
      }
      const metadata = ['---', `title: ${JSON.stringify(title ?? '')}`, `url: ${JSON.stringify(doc.url ?? '')}`,
        digest, `syncedAt: ${new Date(this.now()).toISOString()}`, '---', ''].join('\n');
      await writeMarkdown(path, `${metadata}\n${doc.markdown}`);
      files.push(file);
    }
    await this.#refreshIndex(watch, root);
    return { root, synced: files.length, files };
  }

  async recallForBug(watch, bug, { maxChars = 12000 } = {}) {
    const budget = Math.max(0, maxChars);
    const query = [bug.title || bug.bugTitle, bug.description || bug.body, bug.workItemId || bug.id].filter(Boolean).join('\n').slice(0, 4000);
    const [memory, local] = await Promise.allSettled([
      (async () => watch.knowledge?.hindsight?.enabled !== false && this.memory
        ? this.memory.recall({ projectId: watch.projectId, query, limit: 8 }) : [])(),
      watch.knowledge?.markdown?.enabled !== false ? this.#localContext(watch, budget - historyHeading.length) : []
    ]);
    const matches = memory.status === 'fulfilled' ? memory.value : [];
    const excerpts = local.status === 'fulfilled' ? local.value : [];
    if (local.status === 'rejected') this.log(`读取本地知识库失败：${local.reason.message}`);

    let text = historyHeading.slice(0, budget);
    const localFiles = [];
    if (matches.length) {
      const hindsight = `\n\n## Hindsight\n${matches.map(item => `- ${item.text}`).join('\n')}`;
      const remaining = budget - text.length;
      text += hindsight.slice(0, excerpts.length ? Math.floor(remaining / 2) : remaining);
    }
    for (const { path, heading, excerpt } of excerpts) {
      const remaining = budget - text.length - heading.length;
      if (remaining <= 0) continue;
      text += heading + excerpt.slice(0, remaining);
      localFiles.push(path);
    }
    return { text, hindsightCount: matches.length, localFiles };
  }

  async #localContext(watch, remaining) {
    if (remaining <= 0) return [];
    const root = this.resolveRoot(watch);
    if (!(await statIfPresent(root))?.isDirectory()) return [];
    const requirements = await Array.fromAsync(markdownFiles(root, join(root, 'requirements')));
    const bugs = await Array.fromAsync(markdownFiles(root, join(root, 'bugs')));
    bugs.sort((a, b) => b.updatedAt - a.updatedAt);
    const paths = ['pitfalls.md', ...requirements.map(file => file.path), ...bugs.slice(0, 5).map(file => file.path)];
    const excerpts = [];
    for (const path of paths) {
      const heading = `\n\n## ${path}\n`;
      if (remaining <= heading.length) continue;
      try {
        const { content } = await this.readFile(watch, path);
        if (!content) continue;
        const excerpt = content.slice(0, Math.min(1500, remaining - heading.length));
        excerpts.push({ path, heading, excerpt });
        remaining -= heading.length + excerpt.length;
      } catch (error) {
        if (error.code !== 'ENOENT') this.log(`读取本地知识库文件失败：${path} ${error.message}`);
      }
    }
    return excerpts;
  }

  async recordBugFix(watch, run) {
    const id = run.workItemId;
    const title = run.bugTitle || id;
    const rule = watch.name || watch.slug || watch.id;
    const targetBranch = watch.git?.targetBranch ?? '';
    const mergeCommits = run.mergeResults ?? [];
    const lesson = run.prevention ?? '';
    const alreadyFixed = run.resolution === 'already_fixed';
    const content = [
      `# BUG-${id} ${oneLine(title)}`, '',
      `- Bug ID: ${id}`, `- Meegle: ${run.workItemUrl ?? run.bugUrl ?? ''}`, `- 规则: ${rule}`,
      ...(alreadyFixed ? [`- 处理结果: 已在代码核实修复${run.closeResult?.finalStateName ? `并关闭（${run.closeResult.finalStateName}）` : ''}`] : []),
      `- 所属需求: ${[run.requirementId, run.requirementTitle, run.requirementUrl].filter(Boolean).join(' · ')}`,
      `- 影响仓库: ${JSON.stringify(run.affectedRepos ?? [])}`, `- 影响文件: ${JSON.stringify(run.affectedFiles ?? [])}`,
      `- 修复分支: ${run.fixBranch ?? ''}`, `- 修复 Commit: ${run.fixCommit ?? ''}`,
      `- 合并目标分支: ${targetBranch}`, `- 合并 Commit: ${JSON.stringify(mergeCommits)}`,
      `- E2E 模式: ${run.e2eMode ?? ''}`, `- E2E 结果: ${JSON.stringify(run.e2eResult ?? null)}`, '',
      ...(alreadyFixed ? ['## 已修复核验证据', '', run.alreadyFixedEvidence, ''] : []),
      '## 现象', '', run.symptoms ?? '', '', '## 根因分析', '', run.rootCause ?? '', '', '## 防复发教训', '', lesson, ''
    ].join('\n');

    let root = null;
    const markdownFiles = [];
    if (watch.knowledge?.markdown?.enabled !== false) {
      root = this.resolveRoot(watch);
      const bugPath = join('bugs', `BUG-${safeSlug(id)}.md`);
      await ensureDirectory(root);
      await ensureDirectory(join(root, 'bugs'));
      await writeMarkdown(join(root, bugPath), content);

      const pitfallsPath = join(root, 'pitfalls.md');
      const previous = (await statIfPresent(pitfallsPath))?.isFile() ? await readFile(pitfallsPath, 'utf8') : '# 防复发记录\n';
      const anchor = `<!-- bug:${id} -->`;
      const item = `- ${oneLine(title)}${lesson ? ` — ${oneLine(lesson)}` : ''} ([复盘](${bugPath}))`;
      const lines = previous.trimEnd().split('\n');
      const existing = lines.indexOf(anchor);
      if (existing === -1) lines.push('', anchor, item);
      else lines.splice(existing + 1, lines[existing + 1]?.startsWith('- ') ? 1 : 0, item);
      await writeMarkdown(pitfallsPath, `${lines.join('\n')}\n`);
      await this.#refreshIndex(watch, root);
      markdownFiles.push(bugPath, 'pitfalls.md', 'README.md');
    }

    let hindsightSaved = false;
    let hindsightError = null;
    if (watch.knowledge?.hindsight?.enabled !== false && this.memory) {
      try {
        await this.memory.retain({ projectId: watch.projectId, title: `[BugFix] ${title}`, content, kind: 'note',
          tags: ['bug-fix', `watch:${watch.id}`, `bug:${id}`],
          metadata: { watchId: watch.id, runId: run.id, workItemId: id, targetBranch, mergeCommits },
          documentId: `darwin:bugfix:${watch.projectId}:${watch.id}:${id}:${run.contentDigest}` });
        hindsightSaved = true;
      } catch (error) { hindsightError = error instanceof Error ? error.message : String(error); }
    }
    return { root, markdownFiles, hindsightSaved, hindsightError };
  }

  async #refreshIndex(watch, root) {
    const lines = ['# 知识库', '', `- 项目: ${watch.projectId}`, `- 规则: ${watch.name || watch.slug || watch.id} (${watch.id})`,
      `- 目标分支: ${watch.git?.targetBranch ?? ''}`, '', '## 关联需求文档', ''];
    for await (const file of markdownFiles(root, join(root, 'requirements'))) {
      lines.push(`- [${basename(file.path, '.md')}](${file.path})`);
    }
    lines.push('', '## 历史 Bug 复盘', '', '| Bug | 标题 |', '| --- | --- |');
    for await (const file of markdownFiles(root, join(root, 'bugs'))) {
      const id = basename(file.path, '.md');
      const heading = (await this.readFile(watch, file.path)).content.split('\n', 1)[0];
      const title = heading.startsWith(`# ${id} `) ? heading.slice(id.length + 3) : heading.replace(/^#\s+/, '');
      lines.push(`| [${id}](${file.path}) | ${title.replaceAll('|', '\\|')} |`);
    }
    await writeMarkdown(join(root, 'README.md'), `${lines.join('\n')}\n`);
  }

  async listFiles(watch) {
    const files = [];
    for await (const file of markdownFiles(this.resolveRoot(watch), undefined, true)) {
      files.push(file);
      if (files.length === 200) break;
    }
    return files;
  }

  async readFile(watch, relativePath) {
    const root = resolve(this.resolveRoot(watch));
    if (isAbsolute(relativePath) || relativePath.includes('..') || relativePath.includes('\0') || extname(relativePath) !== '.md') {
      throw new Error('知识库 Markdown 相对路径无效。');
    }
    const path = relative(root, resolve(root, relativePath));
    if (isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) throw new Error('路径超出知识库根目录。');
    const parts = path.split(sep);
    let current = root;
    for (const part of ['.', ...parts.slice(0, -1)]) {
      current = join(current, part);
      if (!(await lstat(current)).isDirectory()) throw new Error('知识库路径不得经过符号链接。');
    }
    const file = join(current, parts.at(-1));
    const info = await lstat(file);
    if (!info.isFile()) throw new Error('知识库路径必须指向普通 Markdown 文件。');
    return { path, content: await readFile(file, 'utf8'), updatedAt: info.mtimeMs };
  }
}
