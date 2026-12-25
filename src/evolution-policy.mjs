import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, relative, sep } from 'node:path';
import { checkDiffAgainstPostmortems, loadPostmortems } from '../scripts/postmortem-check.mjs';

const workspaces = new WeakMap();
const targets = new Set(['god', 'loopx', 'flux']);
const stable = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
export const fingerprint = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : stable(value)).digest('hex');
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 16384 && !/[\x00-\x1f\x7f]/.test(value);
const positive = (value, fallback, max) => {
  value ??= fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error('自迭代预算必须为有界正整数。');
  return value;
};
export const within = (root, path) => { const rel = relative(root, path); return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)); };
export function relativeFile(value) {
  if (!text(value) || isAbsolute(value) || value.split(/[\\/]/).some(part => !part || part === '..' || part === '.' || part === '.git')) throw new Error('自迭代文件必须是项目内相对路径。');
  return value;
}
function commands(value, required = false, builtin) {
  if (!Array.isArray(value) || (required && !value.length) || value.length > 20) throw new Error('自迭代命令须为非空 argv 数组列表。');
  return value.map(argv => {
    if (!Array.isArray(argv) || !argv.length || argv.length > 100 || argv.some(arg => !text(arg))) throw new Error('自迭代命令须为固定 argv。');
    const executable = basename(argv[0]).toLowerCase().replace(/\.exe$/, '');
    if (argv[0].startsWith('god:') && (argv.length !== 1 || argv[0] !== builtin)) throw new Error('内置文件安装操作不允许出现在此阶段。');
    if (['sh', 'bash', 'zsh', 'fish', 'cmd', 'powershell', 'pwsh', 'go'].includes(executable)) throw new Error('自迭代不调用 shell；Go 构建测试须使用 agent-go。');
    return [...argv];
  });
}
export function evolutionSettings(config) {
  const raw = config.evolution ?? {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw.enabled !== undefined && typeof raw.enabled !== 'boolean')) throw new Error('evolution 配置无效。');
  const executor = raw.executor ?? 'codex', reviewer = raw.reviewer ?? 'claude';
  if (!['codex', 'claude'].includes(executor) || !['codex', 'claude'].includes(reviewer) || executor === reviewer) throw new Error('自迭代须指定不同的执行者与只读审查者。');
  if (raw.targets !== undefined && (!raw.targets || typeof raw.targets !== 'object' || Array.isArray(raw.targets))) throw new Error('自迭代 targets 无效。');
  const recipes = Object.fromEntries(Object.entries(raw.targets ?? {}).map(([name, recipe]) => {
    if (!targets.has(name) || !recipe || !config.projects?.[recipe.project]) throw new Error('自迭代目标须为 god/loopx/flux 并绑定已允许项目。');
    const root = realpathSync(config.projects[recipe.project]);
    if (!Array.isArray(recipe.files) || !recipe.files.length || recipe.files.length > 256) throw new Error('自迭代须声明准备产物与安装文件映射。');
    const files = recipe.files.map(item => {
      const from = relativeFile(item?.from);
      if (!text(item?.to) || !isAbsolute(item.to.startsWith('~/') ? resolve(homedir(), item.to.slice(2)) : item.to)) throw new Error('安装目标必须是绝对路径。');
      const to = item.to.startsWith('~/') ? resolve(homedir(), item.to.slice(2)) : resolve(item.to);
      if (within(root, to)) throw new Error('安装路径不能覆盖目标源码。');
      const inputs = item.inputs ?? [from];
      if (!Array.isArray(inputs) || !inputs.length || inputs.length > 100) throw new Error('安装单元须声明源码输入。');
      if (item.block !== undefined && !/^[a-z][a-z0-9-]{0,63}$/.test(item.block)) throw new Error('托管文档块身份无效。');
      return { from, to, inputs: inputs.map(relativeFile), ...(item.block ? { block: item.block } : {}) };
    });
    const install = commands(recipe.install, true, 'god:copy');
    if (install.some(([command]) => command === 'god:copy') &&
        new Set(files.map(file => file.block ? file.to + '#' + file.block : file.to)).size !== files.length) throw new Error('god:copy 安装目标不能重复。');
    const sourceOnly = recipe.sourceOnly ?? [];
    if (!Array.isArray(sourceOnly) || sourceOnly.some(path => !/^(?:tests?(?:\/|$)|docs(?:\/|$)|examples(?:\/|$)|\.loopx(?:\/|$)|README(?:\.[\w-]+)?\.md$|\.gitignore$|\.gitattributes$|config\.example\.json$)/.test(path))) throw new Error('sourceOnly 只能声明文档、示例和测试，不能跳过功能代码安装。');
    return [name, { project: recipe.project, root, setup: commands(recipe.setup ?? []), verify: commands(recipe.verify, true), prepare: commands(recipe.prepare ?? []),
      install, health: commands(recipe.health, true), rollback: commands(recipe.rollback ?? [], false, 'god:restore'), files,
      sourceOnly: sourceOnly.map(relativeFile) }];
  }));
  if (raw.enabled && !Object.keys(recipes).length) throw new Error('启用自迭代须配置至少一个目标配方。');
  return { enabled: raw.enabled ?? false, executor, reviewer, targets: recipes,
    cooldownMs: positive(raw.cooldownMs, 3600000, 86400000), maxPending: positive(raw.maxPending, 20, 100),
    timeoutMs: positive(raw.timeoutMs, 1800000, 3600000), commandTimeoutMs: positive(raw.commandTimeoutMs, 600000, 3600000) };
}
export function policyDigest(config) { return fingerprint({ owner: config.ownerOpenId, app: config.appId, settings: evolutionSettings(config) }); }
export function grantEvolutionWorkspace(config, id, path) {
  let grants = workspaces.get(config); if (!grants) workspaces.set(config, grants = new Map());
  grants.set(id, realpathSync(path));
}
export function revokeEvolutionWorkspace(config, id) { workspaces.get(config)?.delete(id); }
export function evolutionCwdAllowed(config, cwd) {
  try { return [...(workspaces.get(config)?.values() ?? [])].includes(realpathSync(cwd)); } catch { return false; }
}

const MAX_UNTRACKED_POSTMORTEM_BYTES = 2 * 1024 * 1024;

function runPostmortemGit(workspace, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const result = spawnSync('git', [
    '--literal-pathspecs',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'gc.auto=0',
    '-c', 'maintenance.auto=false',
    '-C', workspace,
    ...args,
  ], {
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.error || result.status !== 0) {
    throw new Error(`自迭代 Postmortem Git diff 失败（${args[0]}）：${result.error?.code ?? result.status}。`);
  }
  return result.stdout;
}

function readUntrackedFileDiff(canonicalWorkspace, relPath) {
  const normalized = String(relPath).replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('docs/postmortem/')) return '';
  const target = resolve(canonicalWorkspace, normalized);
  if (!within(canonicalWorkspace, target)) return '';
  let initial;
  try { initial = lstatSync(target); } catch { return ''; }
  if (initial.isSymbolicLink() || !initial.isFile() || initial.size > MAX_UNTRACKED_POSTMORTEM_BYTES) return '';
  let canonicalTarget;
  try { canonicalTarget = realpathSync(target); } catch { return ''; }
  if (!within(canonicalWorkspace, canonicalTarget)) return '';
  const fd = openSync(canonicalTarget, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let buf;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== initial.dev || stat.ino !== initial.ino || stat.size > MAX_UNTRACKED_POSTMORTEM_BYTES) {
      return '';
    }
    buf = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  if (buf.includes(0)) return '';
  const content = buf.toString('utf8');
  if (!content) return '';
  const lines = content.split('\n');
  if (lines.length && lines.at(-1) === '') lines.pop();
  if (!lines.length) return '';
  return [
    `diff --git a/${normalized} b/${normalized}`,
    '--- /dev/null',
    `+++ b/${normalized}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map(line => `+${line}`),
    '',
  ].join('\n');
}

function resolvePostmortemDir(workspace, docsRoot) {
  if (docsRoot) {
    const resolved = resolve(docsRoot);
    const nested = join(resolved, 'postmortem');
    return existsSync(nested) ? nested : resolved;
  }
  return join(resolve(workspace), 'docs', 'postmortem');
}

export function formatEvolutionPostmortemBlock(blockingViolations) {
  const lines = [
    `自迭代被 P0 事故红线拦截（${blockingViolations.length} 项违规，已阻止提交和安装）：`,
    ...blockingViolations.map(v =>
      `- [${v.postmortemId}/${v.ruleId}] (${v.postmortemSeverity}) ${v.file}:${v.line}: ${v.message} (Lesson: ${v.lesson})`),
  ];
  return lines.join('\n');
}

/**
 * Deterministic self-evolution postmortem verification gate.
 * - Any P0 postmortem violation fails closed (`ok: false`, `blocked: true`).
 * - `touched_file` warnings and non-P0 findings are surfaced as structured `reviewNotes`.
 */
export function evaluateEvolutionPostmortems({ workspace, baseCommit, headCommit, docsRoot } = {}) {
  if (typeof workspace !== 'string' || !workspace.trim()) {
    throw new Error('evaluateEvolutionPostmortems requires a non-empty workspace path.');
  }
  const canonicalWorkspace = realpathSync(resolve(workspace));
  const postmortemDir = resolvePostmortemDir(canonicalWorkspace, docsRoot);
  const postmortems = loadPostmortems(postmortemDir);

  const diffArgs = ['diff', '--unified=0', '--no-color'];
  if (baseCommit && headCommit) diffArgs.push(baseCommit, headCommit);
  else if (baseCommit) diffArgs.push(baseCommit);
  else diffArgs.push('HEAD');

  let diffText = runPostmortemGit(canonicalWorkspace, diffArgs);
  if (!headCommit) {
    const untracked = runPostmortemGit(canonicalWorkspace, ['ls-files', '--others', '--exclude-standard', '-z'])
      .split('\0')
      .filter(Boolean);
    if (untracked.length) {
      const extraDiffs = untracked.map(relPath => readUntrackedFileDiff(canonicalWorkspace, relPath)).filter(Boolean);
      if (extraDiffs.length) {
        diffText = `${diffText}${diffText && !diffText.endsWith('\n') ? '\n' : ''}${extraDiffs.join('\n')}`;
      }
    }
  }

  const result = checkDiffAgainstPostmortems(diffText, postmortems);
  const blockingViolations = result.violations.filter(v => v.postmortemSeverity === 'P0');
  const advisoryViolations = result.violations.filter(v => v.postmortemSeverity !== 'P0');
  const touchedFileWarnings = result.warnings.filter(w => w.kind === 'touched_file');
  const patternWarnings = result.warnings.filter(w => w.kind !== 'touched_file');

  const reviewNotes = [
    ...advisoryViolations.map(v => ({
      kind: 'postmortem_violation',
      severity: v.postmortemSeverity,
      postmortemId: v.postmortemId,
      ruleId: v.ruleId,
      file: v.file,
      line: v.line,
      message: v.message,
      lesson: v.lesson,
    })),
    ...touchedFileWarnings.map(w => ({
      kind: 'touched_file',
      severity: w.severity,
      postmortemId: w.postmortemId,
      title: w.title,
      file: w.file,
      lesson: w.lesson,
    })),
    ...patternWarnings.map(w => ({
      kind: 'postmortem_warning',
      severity: w.postmortemSeverity,
      postmortemId: w.postmortemId,
      ruleId: w.ruleId,
      file: w.file,
      line: w.line,
      message: w.message,
      lesson: w.lesson,
    })),
  ];

  const blocked = blockingViolations.length > 0;
  return {
    ok: !blocked,
    blocked,
    postmortemsLoaded: result.postmortemsLoaded,
    filesScanned: result.filesScanned,
    blockingViolations,
    advisoryViolations,
    violations: result.violations,
    warnings: result.warnings,
    touchedFileWarnings,
    reviewNotes,
    reason: blocked ? formatEvolutionPostmortemBlock(blockingViolations) : null,
  };
}
