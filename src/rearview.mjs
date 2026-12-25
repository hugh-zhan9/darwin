import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Rearview — closed-vocabulary, append-only honest footprint ledger.
 *
 * Dual-column separation:
 * - Public columns: `at` (minute-precision UTC ISO), `id` (`rv_...`), `chain`, `mark` (`✓ | ? | !`).
 * - Local-only link column: `local` (`{ sessionId?, runId? }`), NEVER exported in frozen snapshots.
 *
 * Non-negotiable invariants:
 * - Closed vocabulary (fail-closed): only enumerated built-in waypoints and collapsed family
 *   tokens (`mcp`, `skill`, `agent`, `plugin`, `tool`) may ever appear in `chain`. Unknown
 *   waypoints are dropped. Prompts, code, paths, args, stdout, error text, and PII never enter.
 * - Honest receipts: open chains start at `?`, upgrade to `✓` only on an observed completion
 *   receipt, per-waypoint marks are downgrade-only (`✓ -> ? -> !`), and stale open chains
 *   auto-close honestly as `?`.
 */

export const REARVIEW_MARKS = Object.freeze(['✓', '?', '!']);
export const REARVIEW_ROOTS = Object.freeze(['turn', 'agent', 'delivery', 'evolution']);
export const REARVIEW_WAYPOINTS = Object.freeze([
  // execution-context roots (may also appear as nested waypoints)
  'turn',
  'agent',
  'delivery',
  'evolution',
  // core system boundaries & Darwin built-in capabilities
  'provider',
  'memory',
  'history',
  'vision',
  'guard',
  'diagnostic',
  'room',
  'tea',
  'steps',
  'issues',
  'notify',
  'reference',
  // built-in tool waypoints
  'tool_read',
  'tool_write',
  'tool_edit',
  'tool_bash',
  'tool_grep',
  'tool_find',
  'tool_ls',
  'tool_web',
  'tool_browser',
  'tool_image',
  // collapsed family tokens for custom / external / unknown names
  'mcp',
  'skill',
  'plugin',
  'tool',
]);

export const DEFAULT_STALE_MS = 60 * 60_000;

const MARK_SET = new Set(REARVIEW_MARKS);
const ROOT_SET = new Set(REARVIEW_ROOTS);
const WAYPOINT_SET = new Set(REARVIEW_WAYPOINTS);
const MARK_RANK = Object.freeze({ '✓': 0, '?': 1, '!': 2 });

const MINUTE_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;
const ENTRY_ID_RE = /^rv_[a-z0-9]{6,16}$/;
const STATION_RE = /^([a-z0-9_]+)([!?])?$/;

const BUILTIN_TOOL_MAP = Object.freeze({
  read: 'tool_read',
  write: 'tool_write',
  edit: 'tool_edit',
  multiedit: 'tool_edit',
  bash: 'tool_bash',
  shell: 'tool_bash',
  run_command: 'tool_bash',
  run_script: 'tool_bash',
  grep: 'tool_grep',
  ripgrep: 'tool_grep',
  find: 'tool_find',
  glob: 'tool_find',
  ls: 'tool_ls',
  list_dir: 'tool_ls',
  websearch: 'tool_web',
  webfetch: 'tool_web',
  web_search: 'tool_web',
  web_fetch: 'tool_web',
  darwin_memory: 'memory',
  memory: 'memory',
  hindsight: 'memory',
  darwin_history: 'history',
  history: 'history',
  darwin_room: 'room',
  room: 'room',
  darwin_tea: 'tea',
  tea: 'tea',
  darwin_steps: 'steps',
  steps: 'steps',
  darwin_issues: 'issues',
  issues: 'issues',
  darwin_delivery: 'delivery',
  delivery: 'delivery',
  notify_main: 'notify',
  notify: 'notify',
  darwin_subagent: 'agent',
  task: 'agent',
  subagent: 'agent',
  invoke_subagent: 'agent',
  codex: 'agent',
  claude: 'agent',
  agy: 'agent',
  agent: 'agent',
  skill: 'skill',
  load_skill: 'skill',
  use_skill: 'skill',
  vision: 'vision',
  vision_proxy: 'vision',
});

export function rearviewDir(stateDir) {
  return join(stateDir, 'rearview');
}

export function rearviewLedgerPath(stateDir) {
  return join(rearviewDir(stateDir), 'ledger.jsonl');
}

export function rearviewSnapshotDir(stateDir) {
  return join(rearviewDir(stateDir), 'snapshots');
}

export function isValidMark(mark) {
  return typeof mark === 'string' && MARK_SET.has(mark);
}

export function isValidRoot(root) {
  return typeof root === 'string' && ROOT_SET.has(root);
}

export function isValidWaypoint(waypoint) {
  return typeof waypoint === 'string' && WAYPOINT_SET.has(waypoint);
}

export function formatMinuteUtc(ms = Date.now()) {
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  return `${new Date(safeMs).toISOString().slice(0, 16)}Z`;
}

function makeRearviewId() {
  return `rv_${randomBytes(4).toString('hex')}`;
}

function sanitizeLocal(local) {
  if (!local || typeof local !== 'object' || Array.isArray(local)) return undefined;
  const out = {};
  for (const key of ['sessionId', 'runId']) {
    const raw = local[key];
    if (typeof raw === 'string') {
      const cleaned = raw.replace(/[\p{Cc}\u2028\u2029]/gu, '').trim().slice(0, 256);
      if (cleaned) out[key] = cleaned;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Map any raw tool/skill/MCP/agent identifier into the closed vocabulary.
 * Custom MCP servers, skills, plugins, and external agents collapse to family
 * tokens (`mcp`, `skill`, `plugin`, `agent`); unrecognized names collapse to `tool`.
 */
export function mapToolToWaypoint(rawToolName) {
  if (typeof rawToolName !== 'string') return 'tool';
  const trimmed = rawToolName.trim();
  if (!trimmed) return 'tool';
  const lower = trimmed.toLowerCase();

  if (Object.hasOwn(BUILTIN_TOOL_MAP, lower)) return BUILTIN_TOOL_MAP[lower];
  if (WAYPOINT_SET.has(lower)) return lower;
  if (lower.startsWith('mcp__') || lower.startsWith('mcp_') || lower.startsWith('mcp:') || lower.includes('__mcp')) return 'mcp';
  if (lower.startsWith('skill__') || lower.startsWith('skill_') || lower.startsWith('skill:') || lower.startsWith('skill-') || /^\/[a-z0-9][a-z0-9._-]*$/.test(lower)) return 'skill';
  if (lower.startsWith('agent__') || lower.startsWith('agent_') || lower.startsWith('agent:') || lower.startsWith('subagent')) return 'agent';
  if (lower.startsWith('plugin--') || lower.startsWith('plugin__') || lower.startsWith('plugin_') || lower.startsWith('plugin:')) return 'plugin';
  if (lower.includes('browser') || lower.startsWith('iab_')) return 'tool_browser';
  if (lower.includes('image')) return 'tool_image';
  return 'tool';
}

export function parseChain(chain) {
  if (typeof chain !== 'string' || !chain) return null;
  const parts = chain.split('>');
  const root = parts[0];
  if (!ROOT_SET.has(root)) return null;
  const stations = [];
  for (let i = 1; i < parts.length; i++) {
    const match = STATION_RE.exec(parts[i]);
    if (!match || !WAYPOINT_SET.has(match[1])) return null;
    stations.push({ waypoint: match[1], mark: match[2] ?? '✓' });
  }
  return { root, stations };
}

export function isValidChain(chain) {
  return parseChain(chain) !== null;
}

export function isValidPublicEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  return typeof entry.at === 'string' && MINUTE_ISO_RE.test(entry.at)
    && typeof entry.id === 'string' && ENTRY_ID_RE.test(entry.id)
    && isValidChain(entry.chain)
    && isValidMark(entry.mark);
}

export function stripLocal(entry) {
  if (!isValidPublicEntry(entry)) return null;
  return { at: entry.at, id: entry.id, chain: entry.chain, mark: entry.mark };
}

export function formatPublicLine(entry) {
  const pub = stripLocal(entry);
  if (!pub) throw new Error('Invalid rearview entry: public columns failed closed-vocabulary validation.');
  return `${pub.at} ${pub.id} ${pub.chain} ${pub.mark}`;
}

export function queryRearview(entries, filters = {}) {
  const {
    marks,
    root,
    waypoint,
    stationMark,
    since,
    until,
    sessionId,
    runId,
    limit,
    reverse = false,
  } = filters;

  const markFilter = marks === undefined ? null : new Set(Array.isArray(marks) ? marks : [marks]);
  const sinceIso = since instanceof Date ? formatMinuteUtc(since.getTime()) : typeof since === 'number' ? formatMinuteUtc(since) : since;
  const untilIso = until instanceof Date ? formatMinuteUtc(until.getTime()) : typeof until === 'number' ? formatMinuteUtc(until) : until;

  let out = [];
  for (const entry of entries) {
    if (!isValidPublicEntry(entry)) continue;
    if (markFilter && !markFilter.has(entry.mark)) continue;
    if (sinceIso && entry.at < sinceIso) continue;
    if (untilIso && entry.at > untilIso) continue;
    if (sessionId !== undefined && entry.local?.sessionId !== sessionId) continue;
    if (runId !== undefined && entry.local?.runId !== runId) continue;

    if (root !== undefined || waypoint !== undefined || stationMark !== undefined) {
      const parsed = parseChain(entry.chain);
      if (!parsed) continue;
      if (root !== undefined && parsed.root !== root) continue;
      if (waypoint !== undefined) {
        const matchStation = parsed.stations.find(s => s.waypoint === waypoint)
          ?? (parsed.root === waypoint ? { waypoint: parsed.root, mark: entry.mark } : null);
        if (!matchStation) continue;
        if (stationMark !== undefined && matchStation.mark !== stationMark) continue;
      } else if (stationMark !== undefined) {
        if (!parsed.stations.some(s => s.mark === stationMark)) continue;
      }
    }
    out.push(entry);
  }

  if (Number.isInteger(limit) && limit >= 0) {
    out = limit === 0 ? [] : out.slice(-limit);
  }
  return reverse ? out.slice().reverse() : out;
}

export const filterRearview = queryRearview;

export function rearviewStats(entries) {
  const byMark = { '✓': 0, '?': 0, '!': 0 };
  const byRoot = {};
  const byWaypoint = {};
  const byWaypointMark = {};
  let validCount = 0;
  let totalStations = 0;

  for (const entry of entries) {
    if (!isValidPublicEntry(entry)) continue;
    const parsed = parseChain(entry.chain);
    if (!parsed) continue;
    validCount += 1;
    byMark[entry.mark] += 1;
    byRoot[parsed.root] = (byRoot[parsed.root] ?? 0) + 1;
    byWaypoint[parsed.root] = (byWaypoint[parsed.root] ?? 0) + 1;
    totalStations += 1 + parsed.stations.length;
    for (const { waypoint, mark } of parsed.stations) {
      byWaypoint[waypoint] = (byWaypoint[waypoint] ?? 0) + 1;
      byWaypointMark[waypoint] ??= { '✓': 0, '?': 0, '!': 0 };
      byWaypointMark[waypoint][mark] += 1;
    }
  }

  return {
    total: validCount,
    byMark,
    byRoot,
    byWaypoint,
    byWaypointMark,
    avgChainLength: validCount ? Number((totalStations / validCount).toFixed(2)) : 0,
  };
}

export function diffRearview(beforeEntries, afterEntries) {
  const before = rearviewStats(beforeEntries);
  const after = rearviewStats(afterEntries);

  const markDelta = {
    '✓': after.byMark['✓'] - before.byMark['✓'],
    '?': after.byMark['?'] - before.byMark['?'],
    '!': after.byMark['!'] - before.byMark['!'],
  };

  const waypoints = new Set([...Object.keys(before.byWaypoint), ...Object.keys(after.byWaypoint)]);
  const waypointDelta = {};
  const failureDelta = {};
  for (const w of [...waypoints].sort()) {
    const countDiff = (after.byWaypoint[w] ?? 0) - (before.byWaypoint[w] ?? 0);
    if (countDiff !== 0) waypointDelta[w] = countDiff;
    const failDiff = (after.byWaypointMark[w]?.['!'] ?? 0) - (before.byWaypointMark[w]?.['!'] ?? 0);
    if (failDiff !== 0) failureDelta[w] = failDiff;
  }

  const beforeChains = new Set(beforeEntries.filter(isValidPublicEntry).map(e => `${e.chain} ${e.mark}`));
  const afterChains = new Set(afterEntries.filter(isValidPublicEntry).map(e => `${e.chain} ${e.mark}`));

  return {
    beforeTotal: before.total,
    afterTotal: after.total,
    markDelta,
    waypointDelta,
    failureDelta,
    newShapes: [...afterChains].filter(s => !beforeChains.has(s)).sort(),
    vanishedShapes: [...beforeChains].filter(s => !afterChains.has(s)).sort(),
  };
}

/**
 * Export ONLY the 4 public columns (`at id chain mark`) as stable plain text.
 * Local-only fields (`sessionId`, `runId`, etc.) are never included.
 */
export function freezeSnapshot(entries, options = {}) {
  const {
    onlyMarks,
    since,
    until,
    header = true,
    writeToDir,
    now = () => Date.now(),
  } = options;

  const filtered = queryRearview(entries, {
    ...(onlyMarks?.length ? { marks: onlyMarks } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
  });

  const lines = filtered.map(formatPublicLine);
  const headerLines = header ? [
    '# Darwin Rearview snapshot',
    `# ${lines.length} lines. Columns: at(UTC-minute) id chain mark.`,
    '# Closed-vocabulary system waypoints only — zero prompts, paths, args, outputs, or local session links.',
  ] : [];
  const allLines = [...headerLines, ...lines];
  const text = allLines.length ? `${allLines.join('\n')}\n` : '';

  let snapshotPath;
  if (writeToDir) {
    mkdirSync(writeToDir, { recursive: true, mode: 0o700 });
    const ts = new Date(now()).toISOString().slice(0, 10);
    const name = `rearview-${ts}-${randomBytes(4).toString('hex')}.txt`;
    snapshotPath = join(writeToDir, name);
    const tmp = `${snapshotPath}.${process.pid}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, snapshotPath);
  }

  return { text, lines, count: lines.length, ...(snapshotPath ? { path: snapshotPath } : {}) };
}

export class RearviewLedger {
  constructor({ stateDir, staleMs = DEFAULT_STALE_MS, now = () => Date.now(), autoSweepIntervalMs = 0 } = {}) {
    if (typeof stateDir !== 'string' || !stateDir.trim()) {
      throw new Error('RearviewLedger requires a non-empty stateDir.');
    }
    this.stateDir = stateDir;
    this.dir = rearviewDir(stateDir);
    this.path = rearviewLedgerPath(stateDir);
    this.staleMs = Number.isFinite(staleMs) && staleMs > 0 ? staleMs : DEFAULT_STALE_MS;
    this._now = now;
    this._chains = new Map();
    this._sweepTimer = null;
    if (Number.isFinite(autoSweepIntervalMs) && autoSweepIntervalMs > 0) {
      this._sweepTimer = setInterval(() => this.sweepStale(), autoSweepIntervalMs);
      this._sweepTimer.unref?.();
    }
  }

  hasOpenChain(key) {
    return typeof key === 'string' && this._chains.has(key);
  }

  openChains() {
    return [...this._chains.entries()].map(([key, chain]) => ({
      key,
      root: chain.root,
      mark: chain.mark,
      stations: chain.stations.map(s => ({ ...s })),
      startedAt: chain.startedAt,
    }));
  }

  /**
   * Open a new chain starting honestly at `?`.
   * Rejects unknown roots (fail-closed). If `key` already has an open chain,
   * the previous chain is auto-closed honestly as `?`.
   */
  begin(key, root = 'turn', local = undefined) {
    if (typeof key !== 'string' || !key || !isValidRoot(root)) return false;
    this.sweepStale();
    const previous = this._chains.get(key);
    if (previous) {
      this._chains.delete(key);
      this._commitChain(previous, '?');
    }
    this._chains.set(key, {
      root,
      stations: [],
      mark: '?',
      local: sanitizeLocal(local),
      startedAt: this._now(),
    });
    return true;
  }

  /**
   * Record that an open chain passed a closed-vocabulary waypoint.
   * Unknown waypoints are dropped (fail-closed). Per-waypoint marks are
   * strictly downgrade-only (`✓ -> ? -> !`).
   */
  visit(key, waypoint, mark = '?') {
    if (typeof key !== 'string' || !isValidWaypoint(waypoint)) return false;
    const chain = this._chains.get(key);
    if (!chain) return false;
    const safeMark = isValidMark(mark) ? mark : '?';
    const existing = chain.stations.find(s => s.w === waypoint);
    if (!existing) {
      chain.stations.push({ w: waypoint, mark: safeMark });
      return true;
    }
    if (MARK_RANK[safeMark] > MARK_RANK[existing.mark]) {
      existing.mark = safeMark;
    }
    return true;
  }

  /**
   * Close an open chain with its final receipt (`✓` only when observed, `!` on
   * explicit failure, `?` when omitted or uncertain).
   */
  end(key, mark = '?') {
    if (typeof key !== 'string') return null;
    const chain = this._chains.get(key);
    if (!chain) return null;
    this._chains.delete(key);
    const finalMark = isValidMark(mark) ? mark : '?';
    return this._commitChain(chain, finalMark);
  }

  /** Auto-close stale open chains honestly as `?`. */
  sweepStale(referenceNow = this._now()) {
    const closed = [];
    for (const [key, chain] of this._chains) {
      if (referenceNow - chain.startedAt >= this.staleMs) {
        this._chains.delete(key);
        closed.push(this._commitChain(chain, '?', referenceNow));
      }
    }
    return closed;
  }

  _commitChain(chain, mark, timestampMs = this._now()) {
    const parts = [
      chain.root,
      ...chain.stations.map(s => (s.mark === '✓' ? s.w : `${s.w}${s.mark}`)),
    ];
    const entry = {
      at: formatMinuteUtc(timestampMs),
      id: makeRearviewId(),
      chain: parts.join('>'),
      mark,
      ...(chain.local ? { local: chain.local } : {}),
    };
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return entry;
  }

  readEntries({ limit, reverse = false } = {}) {
    this.sweepStale();
    let raw = '';
    try {
      raw = readFileSync(this.path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const entries = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (!isValidPublicEntry(parsed)) continue;
        const local = sanitizeLocal(parsed.local);
        entries.push({
          at: parsed.at,
          id: parsed.id,
          chain: parsed.chain,
          mark: parsed.mark,
          ...(local ? { local } : {}),
        });
      } catch {
        // Ignore truncated/corrupted trailing lines while keeping valid entries readable.
      }
    }
    const sliced = Number.isInteger(limit) && limit >= 0
      ? (limit === 0 ? [] : entries.slice(-limit))
      : entries;
    return reverse ? sliced.slice().reverse() : sliced;
  }

  query(filters = {}) {
    return queryRearview(this.readEntries(), filters);
  }

  stats(filters = {}) {
    return rearviewStats(this.query(filters));
  }

  freeze(options = {}) {
    const entries = this.readEntries();
    return freezeSnapshot(entries, {
      ...options,
      writeToDir: options.write === false ? undefined : (options.writeToDir ?? rearviewSnapshotDir(this.stateDir)),
      now: this._now,
    });
  }

  close({ closeOpenAsUnknown = false } = {}) {
    if (this._sweepTimer) {
      clearInterval(this._sweepTimer);
      this._sweepTimer = null;
    }
    if (closeOpenAsUnknown) {
      for (const [key, chain] of this._chains) {
        this._chains.delete(key);
        this._commitChain(chain, '?');
      }
    }
  }
}

export function createRearviewLedger(options) {
  return new RearviewLedger(options);
}
