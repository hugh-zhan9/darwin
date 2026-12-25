import { requireValue } from '../../god-core/errors.mjs';

export const COORDINATOR_MODES = Object.freeze(['orchestrate_only', 'standard']);

export const DEFAULT_COORDINATOR_POLICY = Object.freeze({
  mode: 'orchestrate_only',
  allowGitMerge: false
});

export function normalizeCoordinatorPolicy({ coordinatorMode, allowGitMerge } = {}, base = DEFAULT_COORDINATOR_POLICY) {
  const mode = coordinatorMode ?? base.mode ?? 'orchestrate_only';
  requireValue(
    COORDINATOR_MODES.includes(mode),
    'invalid_coordinator_mode',
    `无效的协调员执行策略：${mode}（仅支持 orchestrate_only 或 standard）。`,
    400
  );
  const mergeAllowed = allowGitMerge !== undefined ? allowGitMerge : (base.allowGitMerge ?? false);
  requireValue(typeof mergeAllowed === 'boolean', 'invalid_coordinator_mode', 'allowGitMerge 必须为布尔值。', 400);
  return { mode, allowGitMerge: mergeAllowed };
}

export function parseStoredCoordinatorPolicy(rawJson) {
  if (!rawJson) return { ...DEFAULT_COORDINATOR_POLICY };
  const parsed = JSON.parse(rawJson);
  return normalizeCoordinatorPolicy({ coordinatorMode: parsed.mode, allowGitMerge: parsed.allowGitMerge });
}

const ROOM2_TOOL_NAMES = new Set([
  'board_post',
  'board_read',
  'member_add',
  'member_kill',
  'room_complete',
  'room_status',
  'ask_create',
  'conflict_declare',
  'lesson_record'
]);

const SCOUT_ROOM2_TOOL_NAMES = new Set([
  'board_post',
  'board_read',
  'room_status',
  'ask_create',
  'conflict_declare'
]);

const READONLY_TOOLS = new Set([
  // Claude Code
  'Read',
  'Grep',
  'Glob',
  'LS',
  'WebSearch',
  'WebFetch',
  'TodoWrite',
  'TaskList',
  'TaskGet',
  'EnterPlanMode',
  'ExitPlanMode',
  // Codex
  'web_search',
  'update_plan',
  // AGY / generic read-only inspection
  'read_file',
  'grep',
  'grep_search',
  'find_by_name',
  'list_dir',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'search_web'
]);

const SHELL_TOOLS = new Set([
  'Bash',
  'shell',
  'shell_command',
  'exec_command',
  'local_shell',
  'run_command',
  'run_terminal_command'
]);

const ALLOWED_SHELL_PROGRAMS = new Set([
  'git',
  'head',
  'tail',
  'grep',
  'egrep',
  'rg',
  'jq',
  'wc',
  'sort',
  'uniq',
  'cut',
  'tr',
  'cat',
  'echo',
  'printf',
  'sed',
  'ls',
  'find',
  'pwd',
  'date',
  'true',
  'column',
  'nl',
  'fold',
  'stat',
  'file'
]);

const GIT_READONLY_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'merge-base',
  'ls-files',
  'ls-tree',
  'rev-list',
  'describe',
  'shortlog',
  'cat-file',
  'name-rev',
  'symbolic-ref'
]);

const HARMLESS_REDIRECT = /^(?:\d?>&\d|\d?>\s*\/dev\/null|&>\s*\/dev\/null)(?=$|[\s;|&])/;

function scanShell(cmd) {
  const out = { segments: [], substitutions: [], writes: false, backtick: false, unclosedQuote: false, processSub: false, heredoc: false };
  let cur = '';
  let q = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q === "'") {
      cur += c;
      if (c === "'") q = null;
      continue;
    }
    if (c === '\\' && i + 1 < cmd.length) {
      cur += c + cmd[i + 1];
      i++;
      continue;
    }
    if (c === '`') {
      out.backtick = true;
      cur += c;
      continue;
    }
    if (c === '$' && cmd[i + 1] === '(') {
      let depth = 0;
      let j = i + 1;
      let iq = null;
      for (; j < cmd.length; j++) {
        const d = cmd[j];
        if (iq) {
          if (d === iq) iq = null;
          continue;
        }
        if (d === '\\' && j + 1 < cmd.length) {
          j++;
          continue;
        }
        if (d === '"' || d === "'") iq = d;
        else if (d === '(') depth++;
        else if (d === ')' && --depth === 0) break;
      }
      if (depth !== 0) {
        out.writes = true;
        return out;
      }
      out.substitutions.push(cmd.slice(i + 2, j));
      cur += 'SUBST';
      i = j;
      continue;
    }
    if (q === '"') {
      cur += c;
      if (c === '"') q = null;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      cur += c;
      continue;
    }
    if (c === '<' && cmd[i + 1] === '<') {
      out.heredoc = true;
      return out;
    }
    if ((c === '<' || c === '>') && cmd[i + 1] === '(') {
      out.processSub = true;
      return out;
    }
    if (c === '>') {
      const rest = cmd.slice(i - (/\d|&/.test(cmd[i - 1] ?? '') ? 1 : 0));
      if (!HARMLESS_REDIRECT.test(rest)) out.writes = true;
      cur += c;
      continue;
    }
    if (c === '|' || c === ';' || c === '\n' || c === '&') {
      if (c === '&' && cmd[i - 1] === '>') {
        cur += c;
        continue;
      }
      if (cur.trim()) out.segments.push(cur.trim());
      cur = '';
      if ((c === '|' || c === '&') && cmd[i + 1] === c) i++;
      continue;
    }
    cur += c;
  }
  if (q !== null) out.unclosedQuote = true;
  if (cur.trim()) out.segments.push(cur.trim());
  return out;
}

function tokenizeSimple(segment) {
  const tokens = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (q === "'") {
      if (c === "'") q = null;
      else cur += c;
      continue;
    }
    if (q === '"') {
      if (c === '\\' && i + 1 < segment.length) {
        cur += segment[++i];
      } else if (c === '"') {
        q = null;
      } else {
        cur += c;
      }
      continue;
    }
    if (c === '\\' && i + 1 < segment.length) {
      cur += segment[++i];
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      continue;
    }
    if (/\s/.test(c)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += c;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function checkGitTokens(args, policy) {
  let i = 0;
  while (i < args.length) {
    const token = args[i];
    if (token === '-c' || token.startsWith('-c=') || token === '--config-env' || token.startsWith('--config-env=') || token === '--exec-path' || token.startsWith('--exec-path=')) {
      return 'orchestration-only coordinator cannot pass git config/exec override flags';
    }
    if (token === '-C' || token === '--git-dir' || token === '--work-tree') {
      i += 2;
      continue;
    }
    if (token.startsWith('--git-dir=') || token.startsWith('--work-tree=') || token === '--no-pager' || token === '-P' || token === '--bare') {
      i += 1;
      continue;
    }
    if (token.startsWith('-')) {
      return `git global option \`${token}\` is not allowed in orchestration-only mode`;
    }
    break;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (!sub) return 'git requires an explicit read-only subcommand';
  if (sub === 'merge') {
    if (!policy.allowGitMerge) {
      return 'git merge is disabled for this coordinator (allowGitMerge=false)';
    }
    if (rest.some(t => /^--(?:exec|strategy-option|verify-signatures)/.test(t))) {
      return 'unsafe git merge flag is not allowed';
    }
    return null;
  }
  if (sub === 'branch') {
    const mutating = rest.some(t => /^-(?:[dDmMfFcC]|-[a-z]*delete|-[a-z]*move|-[a-z]*copy|-[a-z]*force|-[a-z]*set-upstream|-[a-z]*unset-upstream|-[a-z]*edit-description)/.test(t));
    if (mutating) return 'mutating git branch operation is not allowed in orchestration-only mode';
    const positionals = rest.filter(t => !t.startsWith('-'));
    const hasListFlag = rest.some(t => ['--list', '-l', '-a', '--all', '-r', '--remotes', '--show-current', '--contains', '--merged', '--no-merged'].includes(t));
    if (positionals.length > 0 && !hasListFlag) {
      return 'creating or switching git branches is not allowed in orchestration-only mode';
    }
    return null;
  }
  if (sub === 'worktree') {
    return rest[0] === 'list' ? null : 'only `git worktree list` is allowed in orchestration-only mode';
  }
  if (sub === 'diff' || sub === 'show' || sub === 'log') {
    if (rest.some(t => t === '--ext-diff' || t === '--output' || t.startsWith('--output='))) {
      return `git ${sub} output/ext-diff option is not allowed in orchestration-only mode`;
    }
    return null;
  }
  if (GIT_READONLY_SUBCOMMANDS.has(sub)) return null;
  return `\`git ${sub}\` is not allowed for an orchestration-only coordinator`;
}

const SAFE_SED_ADDR_PRINT = /^(?:\d+|\$)(?:\s*,\s*(?:\d+|\$|\+\d+))?\s*p$/;
const SAFE_SED_ADDR_QUIT = /^(?:\d+|\$)\s*q$/;
const SAFE_SED_REGEX_PRINT = /^\/(?:\\.|[^/\\;])+\/\s*p$/;

function checkSedTokens(args) {
  let hasQuiet = false;
  let endFlags = false;
  const expressions = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!endFlags && token === '--') {
      endFlags = true;
      continue;
    }
    if (!endFlags && token.startsWith('--')) {
      if (token === '--quiet' || token === '--silent') {
        hasQuiet = true;
        continue;
      }
      if (token === '--regexp-extended') continue;
      if (token === '--expression') {
        if (i + 1 >= args.length) return 'sed --expression requires an argument';
        expressions.push(args[++i]);
        continue;
      }
      if (token.startsWith('--expression=')) {
        expressions.push(token.slice('--expression='.length));
        continue;
      }
      return `sed option \`${token}\` is not allowed in orchestration-only mode`;
    }
    if (!endFlags && token.startsWith('-') && token.length > 1) {
      for (let j = 1; j < token.length; j++) {
        const ch = token[j];
        if (ch === 'n') {
          hasQuiet = true;
        } else if (ch === 'E' || ch === 'r') {
          // Extended regex mode is read-only.
        } else if (ch === 'e') {
          if (j + 1 < token.length) {
            expressions.push(token.slice(j + 1));
          } else {
            if (i + 1 >= args.length) return 'sed -e requires an expression';
            expressions.push(args[++i]);
          }
          break;
        } else {
          return `sed flag \`-${ch}\` is not allowed in orchestration-only mode`;
        }
      }
      continue;
    }
    if (expressions.length === 0) {
      expressions.push(token);
    }
  }
  if (!hasQuiet) return 'coordinator may run `sed` only in read-only `-n` mode';
  if (!expressions.length) return 'sed requires an explicit read-only print expression';
  for (const expr of expressions) {
    const parts = expr.split(';').map(p => p.trim()).filter(Boolean);
    if (!parts.length) return 'empty sed expression is not allowed';
    for (const part of parts) {
      if (!SAFE_SED_ADDR_PRINT.test(part) && !SAFE_SED_ADDR_QUIT.test(part) && !SAFE_SED_REGEX_PRINT.test(part)) {
        return `sed expression \`${part}\` is not allowed in orchestration-only mode (only read-only address/regex print or quit allowed)`;
      }
    }
  }
  return null;
}

export function evaluateCoordinatorShell(command, policy = DEFAULT_COORDINATOR_POLICY, depth = 0) {
  if (depth > 4) return 'shell command nesting is too deep';
  if (typeof command !== 'string' || !command.trim()) return 'empty shell command is not allowed';
  const scanned = scanShell(command);
  if (scanned.unclosedQuote) return 'unclosed quote in shell command (fail-closed)';
  if (scanned.heredoc) return 'heredoc (`<<`) is not allowed in orchestration-only mode';
  if (scanned.processSub) return 'process substitution is not allowed in orchestration-only mode';
  if (scanned.backtick) return 'backtick command substitution is not allowed in orchestration-only mode';
  if (scanned.writes) return 'file redirection (`>`) is not allowed in orchestration-only mode';
  if (!scanned.segments.length) return 'empty shell command is not allowed';

  for (const segment of scanned.segments) {
    if (/^(?:\(|\{|if\b|for\b|while\b|until\b|case\b|function\b)/.test(segment)) {
      return 'shell control blocks are not allowed in orchestration-only mode';
    }
    const tokens = tokenizeSimple(segment);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
    const rawProg = tokens[idx] ?? '';
    if (!rawProg) continue;
    const prog = rawProg.split('/').pop();
    const args = tokens.slice(idx + 1);
    if (!ALLOWED_SHELL_PROGRAMS.has(prog)) {
      return `command \`${prog}\` is not allowed for an orchestration-only coordinator; delegate execution to a worker`;
    }
    if (prog === 'sed') {
      const sedErr = checkSedTokens(args);
      if (sedErr) return sedErr;
    }
    if (prog === 'sort') {
      const dangerous = args.some(a => a === '-o' || a.startsWith('-o') && a.length > 2 || /^-[a-zA-Z]*o/.test(a) || a === '--output' || a.startsWith('--output=') || a === '--compress-program' || a.startsWith('--compress-program='));
      if (dangerous) return 'mutating/exec `sort` options (`-o`, `--output`, `--compress-program`) are not allowed in orchestration-only mode';
    }
    if (prog === 'rg') {
      const dangerous = args.some(a => a === '--pre' || a.startsWith('--pre=') || a === '--pre-glob' || a.startsWith('--pre-glob='));
      if (dangerous) return '`rg --pre` preprocessor execution is not allowed in orchestration-only mode';
    }
    if (prog === 'find') {
      const dangerous = args.some(a => ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'].includes(a));
      if (dangerous) {
        return 'mutating/exec `find` actions are not allowed in orchestration-only mode';
      }
    }
    if (prog === 'git') {
      const gitErr = checkGitTokens(args, policy);
      if (gitErr) return gitErr;
    }
  }
  for (const sub of scanned.substitutions) {
    const why = evaluateCoordinatorShell(sub, policy, depth + 1);
    if (why) return why;
  }
  return null;
}

function extractShellCommand(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return '';
  const raw = toolInput.command ?? toolInput.cmd ?? toolInput.CommandLine;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && raw.every(item => typeof item === 'string')) {
    if (raw.length === 3 && /(?:^|\/)(?:ba|z|da)?sh$/.test(raw[0]) && /^-l?c$/.test(raw[1])) {
      return raw[2];
    }
    return raw.join(' ');
  }
  return '';
}

function normalizeToolName(rawName) {
  if (typeof rawName !== 'string') return '';
  return rawName.trim();
}

export function evaluateCoordinatorTool(payload, { role = 'coordinator', policy = DEFAULT_COORDINATOR_POLICY } = {}) {
  const effectivePolicy = normalizeCoordinatorPolicy({
    coordinatorMode: policy?.mode,
    allowGitMerge: policy?.allowGitMerge
  });
  const obj = payload && typeof payload === 'object' ? payload : {};
  const tool = normalizeToolName(obj.tool_name ?? obj.toolName ?? obj.tool ?? obj.name ?? '');
  const toolInput = obj.tool_input ?? obj.toolInput ?? obj.arguments ?? obj.input ?? {};

  const isScout = role === 'scout';
  if (!isScout && (role !== 'coordinator' || effectivePolicy.mode !== 'orchestrate_only')) {
    return { decision: 'allow', reason: 'gate inactive for this role/mode', tool, role, mode: effectivePolicy.mode };
  }
  const activeMode = isScout ? 'read_only' : effectivePolicy.mode;
  const shellPolicy = isScout ? { mode: 'orchestrate_only', allowGitMerge: false } : effectivePolicy;
  if (!tool) {
    return {
      decision: 'deny',
      reason: `missing tool name (fail-closed in ${role} ${activeMode} mode)`,
      tool: '',
      role,
      mode: activeMode
    };
  }
  if (tool === 'ask_answer' || tool === 'mcp__room2__ask_answer') {
    return {
      decision: 'deny',
      reason: 'agents are forbidden from answering human asks',
      tool,
      role,
      mode: activeMode
    };
  }
  const allowedRoom2Tools = isScout ? SCOUT_ROOM2_TOOL_NAMES : ROOM2_TOOL_NAMES;
  if (allowedRoom2Tools.has(tool) || (tool.startsWith('mcp__room2__') && allowedRoom2Tools.has(tool.slice('mcp__room2__'.length)))) {
    return { decision: 'allow', reason: 'room2 coordination tool allowed', tool, role, mode: activeMode };
  }
  if (READONLY_TOOLS.has(tool)) {
    return { decision: 'allow', reason: 'read-only inspection tool allowed', tool, role, mode: activeMode };
  }
  if (SHELL_TOOLS.has(tool)) {
    const command = extractShellCommand(toolInput);
    const refusal = evaluateCoordinatorShell(command, shellPolicy);
    if (refusal) {
      return { decision: 'deny', reason: refusal, tool, role, mode: activeMode };
    }
    return { decision: 'allow', reason: 'read-only shell command allowed', tool, role, mode: activeMode };
  }
  if (tool === 'AskUserQuestion') {
    return {
      decision: 'deny',
      reason: 'use room2 `ask_create` instead of AskUserQuestion so the Ask is versioned in the room inbox',
      tool,
      role,
      mode: activeMode
    };
  }
  return {
    decision: 'deny',
    reason: isScout
      ? `tool \`${tool}\` is not allowed for a read-only scout member`
      : `tool \`${tool}\` is not allowed for a coordinator in orchestrate_only mode; delegate file edits and execution to a worktree worker`,
    tool,
    role,
    mode: activeMode
  };
}

function shSingleQuote(str) {
  return `'${str.replace(/'/g, "'\\''")}'`;
}

/**
 * Generates a standalone POSIX PreToolUse hook script compatible with Claude Code
 * and Codex PreToolUse hooks (reads hook JSON from stdin, calls the room2 gate
 * endpoint with bearer auth, exits 0 on allow, prints reason to stderr and exits 2
 * on deny or transport error — fail-closed).
 */
export function buildCoordinatorGateHookScript({ gateUrl, token, nodePath = process.execPath } = {}) {
  requireValue(typeof gateUrl === 'string' && /^http:\/\/127\.0\.0\.1:\d+\//.test(gateUrl), 'invalid_gate', 'gateUrl 必须为本机 loopback HTTP 地址。', 400);
  requireValue(typeof token === 'string' && token.length >= 16, 'invalid_gate', 'gate token 无效。', 400);
  const jsBody = [
    'import { readFileSync } from "node:fs";',
    'const raw = readFileSync(0, "utf8");',
    'let payload;',
    'try { payload = raw.trim() ? JSON.parse(raw) : {}; } catch {',
    '  process.stderr.write("room2 coordinator gate: invalid hook JSON (fail-closed)\\n");',
    '  process.exit(2);',
    '}',
    'try {',
    `  const res = await fetch(${JSON.stringify(gateUrl)}, {`,
    '    method: "POST",',
    '    signal: AbortSignal.timeout(5000),',
    `    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + ${JSON.stringify(token)} },`,
    '    body: JSON.stringify(payload)',
    '  });',
    '  if (!res.ok) {',
    '    process.stderr.write("room2 coordinator gate HTTP " + res.status + " (fail-closed)\\n");',
    '    process.exit(2);',
    '  }',
    '  const result = await res.json();',
    '  if (result?.decision === "allow") process.exit(0);',
    '  process.stderr.write((result?.reason || "denied by room2 coordinator gate") + "\\n");',
    '  process.exit(2);',
    '} catch (error) {',
    '  process.stderr.write("room2 coordinator gate unreachable (fail-closed): " + (error?.message || error) + "\\n");',
    '  process.exit(2);',
    '}'
  ].join('\n');
  return `#!/bin/sh\nexec ${shSingleQuote(nodePath)} --input-type=module -e ${shSingleQuote(jsBody)}\n`;
}
