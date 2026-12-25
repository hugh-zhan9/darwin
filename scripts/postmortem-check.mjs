#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

/**
 * Deterministic static postmortem pre-check.
 *
 * Parses YAML frontmatter rules from `docs/postmortem/*.md` and checks git diffs
 * against known anti-patterns and touched-file warnings with ZERO external API dependency.
 *
 * Usage:
 *   node scripts/postmortem-check.mjs [baseRef] [headRef]
 *   node scripts/postmortem-check.mjs --staged
 *   node scripts/postmortem-check.mjs --staged --json
 */

const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const HUNK_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

export function parsePostmortemDocument(source, fileName = '<inline>') {
  const match = FRONTMATTER_RE.exec(String(source ?? ''));
  if (!match) {
    throw new Error(`Postmortem ${fileName} is missing YAML frontmatter.`);
  }
  const meta = parseYaml(match[1]);
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new Error(`Postmortem ${fileName} frontmatter must be a YAML object.`);
  }
  const id = typeof meta.id === 'string' && meta.id.trim() ? meta.id.trim() : null;
  const title = typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : null;
  const severity = typeof meta.severity === 'string' && /^P[0-3]$/.test(meta.severity.trim()) ? meta.severity.trim() : null;
  const lesson = typeof meta.lesson === 'string' && meta.lesson.trim() ? meta.lesson.trim() : null;
  if (!id || !title || !severity || !lesson) {
    throw new Error(`Postmortem ${fileName} requires id, title, severity (P0-P3), and lesson.`);
  }

  const files = Array.isArray(meta.files)
    ? meta.files.map(f => String(f).trim()).filter(Boolean)
    : [];

  const antiPatterns = [];
  if (Array.isArray(meta.antiPatterns)) {
    for (let i = 0; i < meta.antiPatterns.length; i++) {
      const rule = meta.antiPatterns[i];
      if (!rule || typeof rule !== 'object' || typeof rule.pattern !== 'string' || !rule.pattern) {
        throw new Error(`Postmortem ${fileName} antiPatterns[${i}] requires a non-empty pattern.`);
      }
      const flags = typeof rule.flags === 'string' ? rule.flags.replace(/g/g, '') : '';
      let regex;
      try {
        regex = new RegExp(rule.pattern, flags);
      } catch (error) {
        throw new Error(`Postmortem ${fileName} antiPatterns[${i}] invalid regex: ${error.message}`);
      }
      antiPatterns.push({
        id: typeof rule.id === 'string' && rule.id.trim() ? rule.id.trim() : `${id}-rule-${i + 1}`,
        pattern: rule.pattern,
        flags,
        regex,
        severity: rule.severity === 'warning' ? 'warning' : 'error',
        scope: rule.scope === 'all' ? 'all' : 'matched_files',
        files: Array.isArray(rule.files) ? rule.files.map(f => String(f).trim()).filter(Boolean) : null,
        message: typeof rule.message === 'string' && rule.message.trim() ? rule.message.trim() : lesson,
      });
    }
  }

  return { id, title, severity, lesson, files, antiPatterns, sourceFile: fileName };
}

export function loadPostmortems(postmortemDir) {
  if (!existsSync(postmortemDir)) return [];
  const entries = readdirSync(postmortemDir)
    .filter(name => name.endsWith('.md') && name.toLowerCase() !== 'readme.md')
    .sort();
  return entries.map(name => {
    const content = readFileSync(join(postmortemDir, name), 'utf8');
    return parsePostmortemDocument(content, name);
  });
}

function globToRegExp(pattern) {
  const regexBody = pattern.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, token => {
    if (token === '**/') return '(?:.+/)?';
    if (token === '**') return '.*';
    if (token === '*') return '[^/]*';
    if (token === '?') return '[^/]';
    return `\\${token}`;
  });
  return new RegExp(`^${regexBody}$`);
}

export function matchesFilePattern(filePath, pattern) {
  const normalizedFile = String(filePath).replace(/\\/g, '/').replace(/^\.\//, '');
  const normalizedPattern = String(pattern).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalizedPattern) return false;
  if (normalizedPattern.endsWith('/')) {
    return normalizedFile.startsWith(normalizedPattern);
  }
  if (normalizedPattern.includes('*') || normalizedPattern.includes('?')) {
    return globToRegExp(normalizedPattern).test(normalizedFile);
  }
  return normalizedFile === normalizedPattern;
}

export function parseUnifiedDiff(diffText) {
  const files = [];
  let current = null;
  let nextLine = 0;

  for (const rawLine of String(diffText ?? '').split('\n')) {
    if (rawLine.startsWith('diff --git ')) {
      current = null;
      continue;
    }
    if (rawLine.startsWith('+++ ')) {
      const target = rawLine.slice(4).trim();
      if (target === '/dev/null') {
        current = null;
        continue;
      }
      const filePath = target.startsWith('b/') ? target.slice(2) : target;
      current = { file: filePath, addedLines: [] };
      files.push(current);
      continue;
    }
    if (!current) continue;
    const hunk = HUNK_RE.exec(rawLine);
    if (hunk) {
      nextLine = Number(hunk[1]);
      continue;
    }
    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      current.addedLines.push({ line: nextLine, text: rawLine.slice(1) });
      nextLine += 1;
    } else if (rawLine.startsWith(' ')) {
      nextLine += 1;
    }
  }
  return files;
}

export function checkDiffAgainstPostmortems(diffText, postmortems, { ignorePrefix = 'docs/postmortem/' } = {}) {
  const parsedFiles = parseUnifiedDiff(diffText)
    .filter(item => !ignorePrefix || !item.file.startsWith(ignorePrefix));
  const violations = [];
  const warnings = [];

  for (const { file, addedLines } of parsedFiles) {
    for (const pm of postmortems) {
      const fileMatched = pm.files.some(pattern => matchesFilePattern(file, pattern));
      if (fileMatched) {
        warnings.push({
          kind: 'touched_file',
          postmortemId: pm.id,
          title: pm.title,
          severity: pm.severity,
          file,
          lesson: pm.lesson,
        });
      }

      for (const rule of pm.antiPatterns) {
        const applies = rule.files
          ? rule.files.some(pattern => matchesFilePattern(file, pattern))
          : (rule.scope === 'all' || pm.files.length === 0 || fileMatched);
        if (!applies) continue;

        for (const { line, text } of addedLines) {
          if (!rule.regex.test(text)) continue;
          const finding = {
            kind: 'anti_pattern',
            postmortemId: pm.id,
            title: pm.title,
            postmortemSeverity: pm.severity,
            ruleId: rule.id,
            severity: rule.severity,
            file,
            line,
            snippet: text.trim().slice(0, 200),
            message: rule.message,
            lesson: pm.lesson,
          };
          if (rule.severity === 'warning') warnings.push(finding);
          else violations.push(finding);
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    postmortemsLoaded: postmortems.length,
    filesScanned: parsedFiles.length,
    violations,
    warnings,
  };
}

function cleanGitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return { ...env, GIT_TERMINAL_PROMPT: '0' };
}

export function getGitDiff({ cwd = process.cwd(), staged = false, baseRef, headRef } = {}) {
  const args = ['diff', '--unified=0', '--no-color'];
  let mode;
  if (staged) {
    mode = 'staged';
    args.push('--cached');
  } else if (baseRef && headRef) {
    mode = 'range';
    args.push(baseRef, headRef);
  } else if (baseRef) {
    mode = 'range';
    if (baseRef.includes('..')) args.push(baseRef);
    else args.push(baseRef, 'HEAD');
  } else {
    mode = 'working-tree';
    args.push('HEAD');
  }

  const diffText = execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: cleanGitEnv(),
  });
  const resolvedHeadRef = staged ? null : (headRef ?? (baseRef && !baseRef.includes('..') ? 'HEAD' : null));
  return { mode, baseRef: baseRef ?? null, headRef: resolvedHeadRef, diffText };
}

export function parseCliArgs(argv) {
  const options = { staged: false, json: false, strict: false, postmortemDir: null, cwd: null, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--staged' || arg === '--cached') options.staged = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--strict') options.strict = true;
    else if (arg === '--dir') {
      const value = argv[++i];
      if (!value) throw new Error('--dir requires a path.');
      options.postmortemDir = value;
    } else if (arg === '--cwd') {
      const value = argv[++i];
      if (!value) throw new Error('--cwd requires a path.');
      options.cwd = value;
    }
    else if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown flag: ${arg}`);
    else options.positional.push(arg);
  }
  if (options.staged && options.positional.length > 0) {
    throw new Error('Cannot combine --staged with baseRef/headRef arguments.');
  }
  if (options.positional.length > 2) {
    throw new Error('Expected at most two ref arguments: [baseRef] [headRef].');
  }
  return options;
}

function resolveDefaultPostmortemDir(cwd) {
  const localDir = resolve(cwd, 'docs/postmortem');
  if (existsSync(localDir)) return localDir;
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      env: cleanGitEnv(),
    }).trim();
    if (top) {
      const repoDir = resolve(top, 'docs/postmortem');
      if (existsSync(repoDir)) return repoDir;
    }
  } catch {
    // Let getGitDiff report git errors consistently.
  }
  return localDir;
}

export function runPostmortemCheck(options = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const postmortemDir = options.postmortemDir
    ? resolve(cwd, options.postmortemDir)
    : resolveDefaultPostmortemDir(cwd);
  const postmortems = loadPostmortems(postmortemDir);
  const { mode, baseRef, headRef, diffText } = getGitDiff({
    cwd,
    staged: Boolean(options.staged),
    baseRef: options.baseRef,
    headRef: options.headRef,
  });
  const result = checkDiffAgainstPostmortems(diffText, postmortems);
  const ok = options.strict
    ? result.violations.length === 0 && result.warnings.length === 0
    : result.violations.length === 0;
  return { ...result, ok, mode, baseRef, headRef };
}

export function formatTextReport(report) {
  const rangeLabel = report.baseRef
    ? (report.headRef ? ` ${report.baseRef}..${report.headRef}` : ` ${report.baseRef}`)
    : '';
  const lines = [
    `Postmortem check (${report.mode}${rangeLabel}): ${report.postmortemsLoaded} rule(s), ${report.filesScanned} file(s) scanned.`,
  ];
  if (report.violations.length) {
    lines.push('', `Violations (${report.violations.length}):`);
    for (const v of report.violations) {
      lines.push(`- [${v.postmortemId}/${v.ruleId}] (${v.postmortemSeverity}) ${v.file}:${v.line}: ${v.message}`);
      lines.push(`    + ${v.snippet}`);
      lines.push(`    Lesson: ${v.lesson}`);
    }
  }
  if (report.warnings.length) {
    lines.push('', `Warnings (${report.warnings.length}):`);
    for (const w of report.warnings) {
      if (w.kind === 'touched_file') {
        lines.push(`- [${w.postmortemId}] (${w.severity}) touched ${w.file} — ${w.title}`);
        lines.push(`    Lesson: ${w.lesson}`);
      } else {
        lines.push(`- [${w.postmortemId}/${w.ruleId}] (${w.postmortemSeverity}) ${w.file}:${w.line}: ${w.message}`);
      }
    }
  }
  if (!report.violations.length && !report.warnings.length) {
    lines.push('OK: no postmortem violations or touched-file warnings.');
  } else if (report.ok) {
    lines.push('', 'OK: 0 blocking violations (review advisory warnings above).');
  }
  return lines.join('\n');
}

function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log('Usage: node scripts/postmortem-check.mjs [baseRef] [headRef] [--staged] [--json] [--strict] [--dir <path>] [--cwd <path>]');
    process.exit(0);
  }
  const report = runPostmortemCheck({
    cwd: parsed.cwd ?? process.cwd(),
    postmortemDir: parsed.postmortemDir ?? 'docs/postmortem',
    staged: parsed.staged,
    baseRef: parsed.positional[0],
    headRef: parsed.positional[1],
    strict: parsed.strict,
  });
  if (parsed.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTextReport(report));
  }
  process.exit(report.ok ? 0 : 1);
}

const isBundled = typeof GOD_BUNDLED !== 'undefined' && GOD_BUNDLED;
const isEntrypoint = !isBundled
  && Boolean(process.argv[1])
  && basename(fileURLToPath(import.meta.url)) === 'postmortem-check.mjs'
  && (() => {
    try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
    catch { return resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
  })();
if (isEntrypoint) {
  try {
    main();
  } catch (error) {
    console.error(`postmortem-check failed: ${error.message}`);
    process.exit(2);
  }
}
