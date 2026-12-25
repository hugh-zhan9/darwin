import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { readDarwinNativeConfig } from './darwin-native-config.mjs';
import {
  REARVIEW_MARKS,
  REARVIEW_ROOTS,
  REARVIEW_WAYPOINTS,
  createRearviewLedger,
  diffRearview,
  formatMinuteUtc,
  formatPublicLine,
  freezeSnapshot,
  isValidMark,
  isValidRoot,
  isValidWaypoint,
  rearviewSnapshotDir,
  stripLocal,
} from './rearview.mjs';
import {
  createCrystalObserver,
  createCrystalReviewer,
  sha256Hex,
} from './skill-crystal.mjs';
import {
  formatTextReport as formatPostmortemTextReport,
  parseCliArgs as parsePostmortemCliArgs,
  runPostmortemCheck,
} from '../scripts/postmortem-check.mjs';

export const EVOLUTION_CLI_COMMANDS = Object.freeze(['rearview', 'crystal', 'postmortem-check']);

const REARVIEW_ACTIONS = new Set(['show', 'last', 'stats', 'filter', 'diff', 'freeze']);
const CRYSTAL_ACTIONS = new Set(['list', 'contours', 'nuclei', 'drafts', 'draft', 'show', 'confirm', 'dismiss']);
const CRYSTAL_REVIEW_STATES = new Set(['pending_review', 'confirmed', 'dismissed']);
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MINUTE_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_READ_BYTES = 8 * 1024 * 1024;

const REARVIEW_HELP = `用法：darwin rearview [show|last|stats|filter|diff|freeze] [选项]
  show              查看脱敏公开轨迹（默认动作）
  last [N]          查看最近 N 条脱敏公开轨迹（默认 10）
  stats             统计标记、根节点和路径站分布
  filter            按条件筛选脱敏公开轨迹
  diff [A] [B]      对比两份快照/账本或 --since 前后变化
  freeze            仅导出 4 列公开快照（at id chain mark），绝不含本地链接

选项：
  --limit N         最多返回 N 条（0～100000）
  --mark ✓|?|!      按终态标记过滤（可重复或逗号分隔）
  --waypoint W      按闭集路径站过滤
  --root R          按根节点过滤（${REARVIEW_ROOTS.join('|')}）
  --station-mark M  按路径站标记过滤（✓|?|!）
  --since ISO       起始 UTC 时间（YYYY-MM-DD 或 ISO 时间）
  --until ISO       截止 UTC 时间（YYYY-MM-DD 或 ISO 时间）
  --reverse         逆序输出
  --no-header       freeze 时省略注释头
  --out PATH        freeze 时原子写入指定文件
  --json            JSON 格式输出
  --config PATH     指定配置文件
  --state-dir PATH  直接指定状态目录`;

const CRYSTAL_HELP = `用法：darwin crystal [子命令] [选项]
  list              查看轮廓计数、晶核候选与草稿总览（默认）
  contours          查看达到轮廓门槛的候选
  nuclei            查看达到晶核门槛的候选（--all 含休眠）
  drafts            查看建议态 SKILL.md 草稿（--state pending_review|confirmed|dismissed）
  draft <crystalId> 为指定晶核生成建议态草稿（仅写入状态目录，不安装）
  show <id>         查看草稿正文与精确 SHA-256 摘要，或查看晶核/候选详情
  confirm <id> --confirm [--sha HEX] [--target DIR] [--note TEXT]
                    显式人工确认并晋升草稿到 ~/.darwin/skills/<name>/SKILL.md（缺 --confirm 一律拒绝）
  dismiss <id> [--note TEXT]
                    驳回待审草稿并将对应晶核置为休眠

选项：
  --json            JSON 格式输出
  --config PATH     指定配置文件
  --state-dir PATH  直接指定状态目录`;

const POSTMORTEM_HELP = `用法：darwin postmortem-check [baseRef] [headRef] [--staged] [--json] [--strict] [--dir PATH] [--cwd PATH]
  [baseRef] [headRef]  检查提交区间 diff（默认检查工作区相对 HEAD）
  --staged             检查暂存区 diff（不可与 ref 参数同用）
  --strict             将 touched_file/warning 也视为失败（退出码 1）
  --json               JSON 格式输出
  --dir PATH           指定 postmortem 规则目录（默认 docs/postmortem）
  --cwd PATH           指定目标 Git 仓库目录`;

function expandHome(value, base, homeDir) {
  if (typeof value !== 'string' || !value.trim() || CONTROL_CHAR_RE.test(value)) {
    throw new Error('路径参数无效。');
  }
  if (value === '~') return resolve(homeDir);
  if (value.startsWith('~/')) return resolve(homeDir, value.slice(2));
  return resolve(base, value);
}

export function resolveEvolutionStateDir({
  configPath,
  explicitConfig = false,
  stateDir,
  defaultConfigPath,
  cwd = process.cwd(),
  homeDir = homedir(),
} = {}) {
  if (stateDir !== undefined) {
    return expandHome(stateDir, cwd, homeDir);
  }
  const effectiveConfig = configPath ? expandHome(configPath, cwd, homeDir) : defaultConfigPath;
  let config = {};
  let configBase = cwd;
  if (effectiveConfig) {
    configBase = dirname(effectiveConfig);
    try {
      config = readDarwinNativeConfig(effectiveConfig);
    } catch (error) {
      if (explicitConfig || error.code !== 'ENOENT') throw error;
    }
  }
  const configuredStateDir = typeof config.stateDir === 'string' && config.stateDir.trim()
    ? config.stateDir
    : '~/.local/state/darwin';
  return expandHome(configuredStateDir, configBase, homeDir);
}

function readRegularFileSafe(filePath, maxBytes = MAX_READ_BYTES) {
  const resolved = resolve(filePath);
  const initial = lstatSync(resolved);
  if (initial.isSymbolicLink() || !initial.isFile()) {
    throw new Error(`目标不是普通文件或为符号链接：${filePath}`);
  }
  if (initial.size > maxBytes) {
    throw new Error(`文件超过允许读取上限（${maxBytes} 字节）：${filePath}`);
  }
  const fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== initial.dev || stat.ino !== initial.ino || stat.size > maxBytes) {
      throw new Error(`文件在读取期间发生变化或超出大小限制：${filePath}`);
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function writeAtomicSafe(filePath, content) {
  const resolved = resolve(filePath);
  const parent = dirname(resolved);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const canonicalParent = realpathSync(parent);
  const target = join(canonicalParent, basename(resolved));
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`拒绝写入符号链接或非普通文件：${filePath}`);
  }
  const tmp = `${target}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, target);
  return target;
}

function takeFlagValue(argv, index, flagName) {
  const token = argv[index];
  const eq = token.indexOf('=');
  if (eq >= 0) {
    const value = token.slice(eq + 1);
    if (!value) throw new Error(`${flagName} 需要非空参数值。`);
    return { value, nextIndex: index };
  }
  const value = argv[index + 1];
  if (value === undefined || value === '') throw new Error(`${flagName} 缺少参数值。`);
  return { value, nextIndex: index + 1 };
}

function parseIsoMinute(value, boundary) {
  const trimmed = String(value ?? '').trim();
  if (DATE_ONLY_RE.test(trimmed)) {
    return `${trimmed}T${boundary === 'until' ? '23:59' : '00:00'}Z`;
  }
  if (MINUTE_ISO_RE.test(trimmed)) return trimmed;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error(`无效的 ISO 时间参数：${JSON.stringify(value)}`);
  }
  return formatMinuteUtc(ms);
}

function parseLimitValue(raw) {
  if (!/^\d+$/.test(raw)) throw new Error(`--limit 必须是非负整数（收到 ${JSON.stringify(raw)}）。`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n > 100000) throw new Error('--limit 超出允许范围（0～100000）。');
  return n;
}

export function parseRearviewArgs(argv) {
  const args = [...argv];
  if (args.length === 1 && (args[0] === '-h' || args[0] === '--help' || args[0] === 'help')) {
    return { help: true };
  }
  let action = 'show';
  let start = 0;
  if (args.length > 0 && !args[0].startsWith('-')) {
    if (!REARVIEW_ACTIONS.has(args[0])) {
      throw new Error(`未知 rearview 子命令：${args[0]}；可选值：${[...REARVIEW_ACTIONS].join('|')}。`);
    }
    action = args[0];
    start = 1;
  }

  const parsed = {
    action,
    marks: [],
    waypoint: undefined,
    root: undefined,
    stationMark: undefined,
    since: undefined,
    until: undefined,
    limit: undefined,
    reverse: false,
    noHeader: false,
    json: false,
    out: undefined,
    configPath: undefined,
    stateDir: undefined,
    positional: [],
    help: false,
  };

  for (let i = start; i < args.length; i++) {
    const arg = args[i];
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (arg === '-h' || arg === '--help') {
      parsed.help = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else if (arg === '--reverse') {
      parsed.reverse = true;
    } else if (arg === '--no-header') {
      parsed.noHeader = true;
    } else if (flag === '--limit') {
      const { value, nextIndex } = takeFlagValue(args, i, '--limit');
      parsed.limit = parseLimitValue(value);
      i = nextIndex;
    } else if (flag === '--mark') {
      const { value, nextIndex } = takeFlagValue(args, i, '--mark');
      const tokens = value.split(',').map(part => part.trim()).filter(Boolean);
      if (!tokens.length) throw new Error(`--mark 不能为空；允许值：${REARVIEW_MARKS.join(' | ')}。`);
      for (const token of tokens) {
        if (!isValidMark(token)) {
          throw new Error(`--mark 无效：${JSON.stringify(token)}；允许值：${REARVIEW_MARKS.join(' | ')}。`);
        }
        parsed.marks.push(token);
      }
      i = nextIndex;
    } else if (flag === '--waypoint') {
      const { value, nextIndex } = takeFlagValue(args, i, '--waypoint');
      if (!isValidWaypoint(value)) {
        throw new Error(`--waypoint 不在闭集词汇表中：${JSON.stringify(value)}；允许值：${REARVIEW_WAYPOINTS.join(', ')}。`);
      }
      parsed.waypoint = value;
      i = nextIndex;
    } else if (flag === '--root') {
      const { value, nextIndex } = takeFlagValue(args, i, '--root');
      if (!isValidRoot(value)) {
        throw new Error(`--root 无效：${JSON.stringify(value)}；允许值：${REARVIEW_ROOTS.join(', ')}。`);
      }
      parsed.root = value;
      i = nextIndex;
    } else if (flag === '--station-mark') {
      const { value, nextIndex } = takeFlagValue(args, i, '--station-mark');
      if (!isValidMark(value)) {
        throw new Error(`--station-mark 无效：${JSON.stringify(value)}；允许值：${REARVIEW_MARKS.join(' | ')}。`);
      }
      parsed.stationMark = value;
      i = nextIndex;
    } else if (flag === '--since') {
      const { value, nextIndex } = takeFlagValue(args, i, '--since');
      parsed.since = parseIsoMinute(value, 'since');
      i = nextIndex;
    } else if (flag === '--until') {
      const { value, nextIndex } = takeFlagValue(args, i, '--until');
      parsed.until = parseIsoMinute(value, 'until');
      i = nextIndex;
    } else if (flag === '--out') {
      const { value, nextIndex } = takeFlagValue(args, i, '--out');
      if (CONTROL_CHAR_RE.test(value)) throw new Error('--out 路径无效。');
      parsed.out = value;
      i = nextIndex;
    } else if (flag === '--config') {
      const { value, nextIndex } = takeFlagValue(args, i, '--config');
      parsed.configPath = value;
      i = nextIndex;
    } else if (flag === '--state-dir') {
      const { value, nextIndex } = takeFlagValue(args, i, '--state-dir');
      parsed.stateDir = value;
      i = nextIndex;
    } else if (arg.startsWith('-')) {
      throw new Error(`rearview 未知选项：${arg}`);
    } else {
      parsed.positional.push(arg);
    }
  }

  if (parsed.help) return parsed;
  if (parsed.out !== undefined && action !== 'freeze') {
    throw new Error('--out 仅可用于 darwin rearview freeze。');
  }
  if (action === 'last') {
    if (parsed.positional.length > 1) throw new Error('darwin rearview last 最多接受一个数量参数。');
    if (parsed.positional.length === 1) {
      if (parsed.limit !== undefined) throw new Error('darwin rearview last 不能同时指定位置数量与 --limit。');
      parsed.limit = parseLimitValue(parsed.positional[0]);
    } else if (parsed.limit === undefined) {
      parsed.limit = 10;
    }
  } else if (action === 'diff') {
    if (parsed.positional.length > 2) throw new Error('darwin rearview diff 最多接受两个快照/账本路径。');
  } else if (parsed.positional.length > 0) {
    throw new Error(`darwin rearview ${action} 不接受额外位置参数：${parsed.positional.join(' ')}`);
  }

  return parsed;
}

function parseRearviewSnapshotOrLedger(filePath) {
  const raw = readRegularFileSafe(filePath);
  const entries = [];
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('{')) {
      try {
        const pub = stripLocal(JSON.parse(line));
        if (pub) entries.push(pub);
      } catch {
        // Ignore corrupted JSONL line.
      }
      continue;
    }
    const cols = line.split(/\s+/);
    if (cols.length === 4) {
      const pub = stripLocal({ at: cols[0], id: cols[1], chain: cols[2], mark: cols[3] });
      if (pub) entries.push(pub);
    }
  }
  return entries;
}

function formatRearviewStatsText(stats) {
  const lines = [
    `Rearview stats: ${stats.total} entries (✓=${stats.byMark['✓']}, ?=${stats.byMark['?']}, !=${stats.byMark['!']}), avg chain=${stats.avgChainLength}`,
  ];
  const roots = Object.entries(stats.byRoot).sort(([a], [b]) => a.localeCompare(b));
  if (roots.length) {
    lines.push(`Roots: ${roots.map(([root, count]) => `${root}=${count}`).join(', ')}`);
  }
  const waypoints = Object.entries(stats.byWaypoint).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (waypoints.length) {
    lines.push('Waypoints:');
    for (const [wp, count] of waypoints) {
      const marks = stats.byWaypointMark[wp];
      const suffix = marks ? ` (✓=${marks['✓']}, ?=${marks['?']}, !=${marks['!']})` : '';
      lines.push(`  - ${wp}: ${count}${suffix}`);
    }
  }
  return lines.join('\n');
}

function formatRearviewDiffText(diff) {
  const fmtDelta = n => (n > 0 ? `+${n}` : `${n}`);
  const lines = [
    `Rearview diff: ${diff.beforeTotal} -> ${diff.afterTotal} entries`,
    `Marks: ✓ ${fmtDelta(diff.markDelta['✓'])}, ? ${fmtDelta(diff.markDelta['?'])}, ! ${fmtDelta(diff.markDelta['!'])}`,
  ];
  const wpDelta = Object.entries(diff.waypointDelta);
  if (wpDelta.length) {
    lines.push(`Waypoint delta: ${wpDelta.map(([k, v]) => `${k}=${fmtDelta(v)}`).join(', ')}`);
  }
  const failDelta = Object.entries(diff.failureDelta);
  if (failDelta.length) {
    lines.push(`Failure delta: ${failDelta.map(([k, v]) => `${k}=${fmtDelta(v)}`).join(', ')}`);
  }
  if (diff.newShapes.length) {
    lines.push(`New shapes (${diff.newShapes.length}):`);
    for (const shape of diff.newShapes) lines.push(`  + ${shape}`);
  }
  if (diff.vanishedShapes.length) {
    lines.push(`Vanished shapes (${diff.vanishedShapes.length}):`);
    for (const shape of diff.vanishedShapes) lines.push(`  - ${shape}`);
  }
  return lines.join('\n');
}

export function runRearviewCli(argv, options = {}) {
  const {
    defaultConfigPath,
    cwd = process.cwd(),
    homeDir = homedir(),
    stdout = text => console.log(text),
  } = options;
  const parsed = parseRearviewArgs(argv);
  if (parsed.help) {
    stdout(REARVIEW_HELP);
    return 0;
  }

  const stateDir = resolveEvolutionStateDir({
    configPath: parsed.configPath,
    explicitConfig: parsed.configPath !== undefined,
    stateDir: parsed.stateDir,
    defaultConfigPath,
    cwd,
    homeDir,
  });
  const ledger = createRearviewLedger({ stateDir });
  const filters = {
    ...(parsed.marks.length ? { marks: parsed.marks } : {}),
    ...(parsed.root ? { root: parsed.root } : {}),
    ...(parsed.waypoint ? { waypoint: parsed.waypoint } : {}),
    ...(parsed.stationMark ? { stationMark: parsed.stationMark } : {}),
    ...(parsed.since ? { since: parsed.since } : {}),
    ...(parsed.until ? { until: parsed.until } : {}),
    ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
    ...(parsed.reverse ? { reverse: true } : {}),
  };

  if (parsed.action === 'show' || parsed.action === 'last' || parsed.action === 'filter') {
    // Public CLI output strips local links unconditionally.
    const entries = ledger.query(filters).map(stripLocal).filter(Boolean);
    if (parsed.json) {
      stdout(JSON.stringify({ count: entries.length, entries }, null, 2));
    } else {
      stdout(entries.length ? entries.map(formatPublicLine).join('\n') : 'No rearview entries found.');
    }
    return 0;
  }

  if (parsed.action === 'stats') {
    const stats = ledger.stats(filters);
    stdout(parsed.json ? JSON.stringify(stats, null, 2) : formatRearviewStatsText(stats));
    return 0;
  }

  if (parsed.action === 'diff') {
    let beforeEntries;
    let afterEntries;
    if (parsed.positional.length === 2) {
      beforeEntries = parseRearviewSnapshotOrLedger(expandHome(parsed.positional[0], cwd, homeDir));
      afterEntries = parseRearviewSnapshotOrLedger(expandHome(parsed.positional[1], cwd, homeDir));
    } else if (parsed.positional.length === 1) {
      beforeEntries = parseRearviewSnapshotOrLedger(expandHome(parsed.positional[0], cwd, homeDir));
      afterEntries = ledger.query(filters).map(stripLocal).filter(Boolean);
    } else if (parsed.since) {
      const baseFilters = { ...filters };
      delete baseFilters.since;
      delete baseFilters.until;
      const all = ledger.query(baseFilters).map(stripLocal).filter(Boolean);
      beforeEntries = all.filter(entry => entry.at < parsed.since);
      afterEntries = all.filter(entry => entry.at >= parsed.since && (!parsed.until || entry.at <= parsed.until));
    } else {
      const all = ledger.query(filters).map(stripLocal).filter(Boolean);
      const mid = Math.floor(all.length / 2);
      beforeEntries = all.slice(0, mid);
      afterEntries = all.slice(mid);
    }
    const diff = diffRearview(beforeEntries, afterEntries);
    stdout(parsed.json ? JSON.stringify(diff, null, 2) : formatRearviewDiffText(diff));
    return 0;
  }

  if (parsed.action === 'freeze') {
    const filtered = ledger.query(filters);
    const frozen = freezeSnapshot(filtered, {
      header: !parsed.noHeader,
      writeToDir: parsed.out ? undefined : rearviewSnapshotDir(stateDir),
    });
    let outputPath = frozen.path;
    if (parsed.out) {
      outputPath = writeAtomicSafe(expandHome(parsed.out, cwd, homeDir), frozen.text);
    }
    if (parsed.json) {
      stdout(JSON.stringify({
        count: frozen.count,
        ...(outputPath ? { path: outputPath } : {}),
        lines: frozen.lines,
        text: frozen.text,
      }, null, 2));
    } else if (parsed.out) {
      stdout(`Frozen ${frozen.count} rearview entries to ${outputPath}`);
    } else {
      stdout(frozen.text.trimEnd());
    }
    return 0;
  }

  throw new Error(`未知 rearview 子命令：${parsed.action}`);
}

export function parseCrystalArgs(argv) {
  const args = [...argv];
  if (args.length === 1 && (args[0] === '-h' || args[0] === '--help' || args[0] === 'help')) {
    return { help: true };
  }
  let action = 'list';
  let start = 0;
  if (args.length > 0 && !args[0].startsWith('-')) {
    if (!CRYSTAL_ACTIONS.has(args[0])) {
      throw new Error(`未知 crystal 子命令：${args[0]}；可选值：${[...CRYSTAL_ACTIONS].join('|')}。`);
    }
    action = args[0];
    start = 1;
  }

  const parsed = {
    action,
    id: undefined,
    confirm: false,
    sha: undefined,
    target: undefined,
    note: undefined,
    all: false,
    state: undefined,
    json: false,
    configPath: undefined,
    stateDir: undefined,
    help: false,
  };

  for (let i = start; i < args.length; i++) {
    const arg = args[i];
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (arg === '-h' || arg === '--help') {
      parsed.help = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else if (arg === '--confirm') {
      parsed.confirm = true;
    } else if (arg === '--all' || arg === '--include-dormant') {
      parsed.all = true;
    } else if (flag === '--sha' || flag === '--digest') {
      const { value, nextIndex } = takeFlagValue(args, i, flag);
      if (!SHA256_RE.test(value)) {
        throw new Error(`${flag} 必须是 64 位十六进制 SHA-256 摘要。`);
      }
      parsed.sha = value.toLowerCase();
      i = nextIndex;
    } else if (flag === '--target') {
      const { value, nextIndex } = takeFlagValue(args, i, '--target');
      if (CONTROL_CHAR_RE.test(value)) throw new Error('--target 路径无效。');
      parsed.target = value;
      i = nextIndex;
    } else if (flag === '--note') {
      const { value, nextIndex } = takeFlagValue(args, i, '--note');
      parsed.note = value;
      i = nextIndex;
    } else if (flag === '--state') {
      const { value, nextIndex } = takeFlagValue(args, i, '--state');
      if (!CRYSTAL_REVIEW_STATES.has(value)) {
        throw new Error(`--state 无效：${JSON.stringify(value)}；允许值：${[...CRYSTAL_REVIEW_STATES].join('|')}。`);
      }
      parsed.state = value;
      i = nextIndex;
    } else if (flag === '--config') {
      const { value, nextIndex } = takeFlagValue(args, i, '--config');
      parsed.configPath = value;
      i = nextIndex;
    } else if (flag === '--state-dir') {
      const { value, nextIndex } = takeFlagValue(args, i, '--state-dir');
      parsed.stateDir = value;
      i = nextIndex;
    } else if (arg.startsWith('-')) {
      throw new Error(`crystal 未知选项：${arg}`);
    } else if (parsed.id === undefined) {
      parsed.id = arg;
    } else {
      throw new Error(`crystal 多余的位置参数：${arg}`);
    }
  }

  if (parsed.help) return parsed;
  if (['show', 'confirm', 'dismiss', 'draft'].includes(action) && !parsed.id) {
    throw new Error(`darwin crystal ${action} 需要指定 <id>。`);
  }
  if (!['show', 'confirm', 'dismiss', 'draft'].includes(action) && parsed.id !== undefined) {
    throw new Error(`darwin crystal ${action} 不接受位置参数：${parsed.id}`);
  }
  if (parsed.target !== undefined && action !== 'confirm') {
    throw new Error('--target 仅可用于 darwin crystal confirm。');
  }
  if (parsed.sha !== undefined && action !== 'confirm') {
    throw new Error('--sha 仅可用于 darwin crystal confirm。');
  }
  return parsed;
}

function summarizeTerm(item) {
  return {
    id: item.id,
    term: item.term,
    stage: item.stage,
    count: item.count,
    turns: item.turns.length,
    sessions: item.sessions.length,
    days: item.days.length,
    observedTools: item.observedTools ?? [],
    updatedAt: item.updatedAt,
  };
}

function formatCrystalOverviewText({ contourCount, nuclei, drafts }) {
  const lines = [
    `Skill Crystal: ${contourCount} contour(s), ${nuclei.length} nucleus(es), ${drafts.length} draft(s)`,
  ];
  if (nuclei.length) {
    lines.push('', 'Nuclei:');
    for (const n of nuclei) {
      lines.push(`  - ${n.id}  "${n.term}"  count=${n.count} turns=${n.turns.length} sessions=${n.sessions.length} days=${n.days.length}${n.dormant ? ' [dormant]' : ''}`);
    }
  }
  if (drafts.length) {
    lines.push('', 'Drafts:');
    for (const d of drafts) {
      lines.push(`  - ${d.id}  slug=${d.slug}  state=${d.reviewState}  sha=${d.digest.slice(0, 12)}  crystal=${d.crystalId}${d.promotedPath ? ` -> ${d.promotedPath}` : ''}`);
    }
  }
  if (!contourCount && !nuclei.length && !drafts.length) {
    lines.push('No crystallized contours, nuclei, or drafts yet.');
  }
  return lines.join('\n');
}

export function runCrystalCli(argv, options = {}) {
  const {
    defaultConfigPath,
    cwd = process.cwd(),
    homeDir = homedir(),
    stdout = text => console.log(text),
  } = options;
  const parsed = parseCrystalArgs(argv);
  if (parsed.help) {
    stdout(CRYSTAL_HELP);
    return 0;
  }

  const stateDir = resolveEvolutionStateDir({
    configPath: parsed.configPath,
    explicitConfig: parsed.configPath !== undefined,
    stateDir: parsed.stateDir,
    defaultConfigPath,
    cwd,
    homeDir,
  });
  const defaultSkillsDir = join(homeDir, '.darwin', 'skills');
  const observer = createCrystalObserver({ stateDir });
  const reviewer = createCrystalReviewer({ stateDir, skillsDir: defaultSkillsDir });

  if (parsed.action === 'list') {
    const contourCount = observer.contourCount();
    const nuclei = observer.listNuclei({ includeDormant: parsed.all });
    const drafts = observer.listDrafts(parsed.state ? { reviewState: parsed.state } : {});
    if (parsed.json) {
      stdout(JSON.stringify({ contourCount, nuclei, drafts }, null, 2));
    } else {
      stdout(formatCrystalOverviewText({ contourCount, nuclei, drafts }));
    }
    return 0;
  }

  if (parsed.action === 'contours') {
    const items = observer.listTerms({ stage: 'contour' }).map(summarizeTerm);
    if (parsed.json) {
      stdout(JSON.stringify({ count: items.length, items }, null, 2));
    } else if (!items.length) {
      stdout('Contours (0): none.');
    } else {
      stdout([
        `Contours (${items.length}):`,
        ...items.map(item => `  - ${item.id}  "${item.term}"  count=${item.count} turns=${item.turns} sessions=${item.sessions} days=${item.days}`),
      ].join('\n'));
    }
    return 0;
  }

  if (parsed.action === 'nuclei') {
    const items = observer.listNuclei({ includeDormant: parsed.all });
    if (parsed.json) {
      stdout(JSON.stringify({ count: items.length, items }, null, 2));
    } else if (!items.length) {
      stdout('Nuclei (0): none.');
    } else {
      stdout([
        `Nuclei (${items.length}):`,
        ...items.map(n => `  - ${n.id}  "${n.term}"  count=${n.count} turns=${n.turns.length} sessions=${n.sessions.length} days=${n.days.length}${n.dormant ? ' [dormant]' : ''}`),
      ].join('\n'));
    }
    return 0;
  }

  if (parsed.action === 'drafts') {
    const items = observer.listDrafts(parsed.state ? { reviewState: parsed.state } : {});
    if (parsed.json) {
      stdout(JSON.stringify({ count: items.length, items }, null, 2));
    } else if (!items.length) {
      stdout('Drafts (0): none.');
    } else {
      stdout([
        `Drafts (${items.length}):`,
        ...items.map(d => `  - ${d.id}  slug=${d.slug}  state=${d.reviewState}  sha=${d.digest.slice(0, 12)}  crystal=${d.crystalId}${d.promotedPath ? ` -> ${d.promotedPath}` : ''}`),
      ].join('\n'));
    }
    return 0;
  }

  if (parsed.action === 'draft') {
    const created = observer.createDraft(parsed.id);
    if (parsed.json) {
      stdout(JSON.stringify(created, null, 2));
    } else {
      stdout([
        `Created advisory draft ${created.id} (slug=${created.slug}, sha256=${created.digest})`,
        `Review with: darwin crystal show ${created.id}`,
        `Promote with: darwin crystal confirm ${created.id} --confirm`,
      ].join('\n'));
    }
    return 0;
  }

  if (parsed.action === 'show') {
    const draft = reviewer.getDraft(parsed.id);
    if (draft) {
      const actualDigest = sha256Hex(draft.content);
      const digestMatches = actualDigest === draft.digest;
      if (parsed.json) {
        stdout(JSON.stringify({ kind: 'draft', ...draft, actualDigest, digestMatches }, null, 2));
      } else {
        stdout([
          `Draft: ${draft.id}`,
          `Slug: ${draft.slug}`,
          `Crystal: ${draft.crystalId}`,
          `State: ${draft.reviewState}`,
          `SHA-256: ${draft.digest}${digestMatches ? '' : ' (MISMATCH!)'}`,
          ...(draft.promotedPath ? [`Promoted: ${draft.promotedPath}`] : []),
          '',
          draft.content.trimEnd(),
        ].join('\n'));
      }
      return 0;
    }
    const nucleus = observer.listNuclei({ includeDormant: true }).find(n => n.id === parsed.id);
    if (nucleus) {
      if (parsed.json) {
        stdout(JSON.stringify({ kind: 'nucleus', ...nucleus }, null, 2));
      } else {
        stdout([
          `Nucleus: ${nucleus.id}`,
          `Term: ${nucleus.term}`,
          `Dormant: ${nucleus.dormant ? 'yes' : 'no'}`,
          `Observations: count=${nucleus.count}, turns=${nucleus.turns.length}, sessions=${nucleus.sessions.length}, days=${nucleus.days.length}`,
          `Observed tools: ${(nucleus.observedTools ?? []).join(', ') || 'none'}`,
        ].join('\n'));
      }
      return 0;
    }
    const term = observer.listTerms().find(t => t.id === parsed.id);
    if (term) {
      if (parsed.json) {
        stdout(JSON.stringify({ kind: 'term', ...summarizeTerm(term) }, null, 2));
      } else {
        const s = summarizeTerm(term);
        stdout(`Term: ${s.id} "${s.term}" stage=${s.stage} count=${s.count} turns=${s.turns} sessions=${s.sessions} days=${s.days}`);
      }
      return 0;
    }
    throw new Error(`未找到 Skill Crystal 记录：${parsed.id}`);
  }

  if (parsed.action === 'confirm') {
    if (!parsed.confirm) {
      throw new Error(`技能草稿晋升被拒绝：必须显式提供 --confirm 才能人工确认安装（已禁止自动批准）。请先执行 "darwin crystal show ${parsed.id}" 审阅内容，再运行 "darwin crystal confirm ${parsed.id} --confirm"。`);
    }
    const draft = reviewer.getDraft(parsed.id);
    if (!draft) throw new Error(`Skill draft not found: ${parsed.id}`);
    const actualDigest = sha256Hex(draft.content);
    if (actualDigest !== draft.digest) {
      throw new Error('Skill promotion rejected: draft content digest does not match recorded state.');
    }
    if (parsed.sha && parsed.sha !== actualDigest) {
      throw new Error(`Skill promotion rejected: --sha mismatch (expected ${actualDigest}, received ${parsed.sha}).`);
    }
    const targetSkillsDir = parsed.target ? expandHome(parsed.target, cwd, homeDir) : defaultSkillsDir;
    const existingTarget = lstatSync(targetSkillsDir, { throwIfNoEntry: false });
    if (existingTarget && (existingTarget.isSymbolicLink() || !existingTarget.isDirectory())) {
      throw new Error(`目标技能目录无效（不能为符号链接或非目录）：${targetSkillsDir}`);
    }
    const confirmation = reviewer.issueHumanConfirmation(parsed.id, {
      actor: 'human',
      note: parsed.note ?? '',
    });
    const promoted = reviewer.confirmDraft(parsed.id, confirmation, { targetSkillsDir });
    if (parsed.json) {
      stdout(JSON.stringify({
        id: promoted.id,
        crystalId: promoted.crystalId,
        slug: promoted.slug,
        reviewState: promoted.reviewState,
        digest: promoted.digest,
        confirmedAt: promoted.confirmedAt,
        promotedPath: promoted.promotedPath,
      }, null, 2));
    } else {
      stdout(`Promoted skill "${promoted.slug}" (${promoted.id}, sha256=${promoted.digest.slice(0, 12)}) -> ${promoted.promotedPath}`);
    }
    return 0;
  }

  if (parsed.action === 'dismiss') {
    const confirmation = reviewer.issueHumanConfirmation(parsed.id, {
      actor: 'human',
      note: parsed.note ?? '',
    });
    const dismissed = reviewer.dismissDraft(parsed.id, confirmation);
    if (parsed.json) {
      stdout(JSON.stringify(dismissed, null, 2));
    } else {
      stdout(`Dismissed skill draft ${dismissed.id} (${dismissed.slug}); backing nucleus marked dormant.`);
    }
    return 0;
  }

  throw new Error(`未知 crystal 子命令：${parsed.action}`);
}

export function runPostmortemCheckCli(argv, options = {}) {
  const { cwd = process.cwd(), stdout = text => console.log(text) } = options;
  const parsed = parsePostmortemCliArgs(argv);
  if (parsed.help) {
    stdout(POSTMORTEM_HELP);
    return 0;
  }
  const report = runPostmortemCheck({
    cwd: parsed.cwd ?? cwd,
    postmortemDir: parsed.postmortemDir ?? undefined,
    staged: parsed.staged,
    baseRef: parsed.positional[0],
    headRef: parsed.positional[1],
    strict: parsed.strict,
  });
  stdout(parsed.json ? JSON.stringify(report, null, 2) : formatPostmortemTextReport(report));
  return report.ok ? 0 : 1;
}

export async function runEvolutionCli(command, argv = [], options = {}) {
  switch (command) {
    case 'rearview':
      return runRearviewCli(argv, options);
    case 'crystal':
      return runCrystalCli(argv, options);
    case 'postmortem-check':
      return runPostmortemCheckCli(argv, options);
    default:
      throw new Error(`未知自迭代子命令：${command}`);
  }
}
