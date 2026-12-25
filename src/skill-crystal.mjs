import { createHash, randomBytes } from 'node:crypto';
import { constants, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync, closeSync, fstatSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

/**
 * Dispersion-gated Skill Crystal suggestion engine.
 *
 * Lifecycle (dispersion-first, never raw burst counts):
 *   observed -> contour (anonymous count only) -> nucleus (candidate with evidence)
 *   nucleus  -> advisory SKILL.md draft (stored in state, NEVER installed)
 *   draft    -> human-confirmed promotion (confirm) or dismissal (dismiss)
 *
 * Structural human-approval guarantee:
 * - Observer interface (`createCrystalObserver`) has NO confirm/promote/install methods
 *   and NO path to any skills directory.
 * - Promotion (`confirmDraft`) requires an unforgeable confirmation proof stamped with
 *   a module-private Symbol (`HUMAN_CONFIRMATION_BRAND`) carrying `actor === 'human'`
 *   plus exact `draftId` and `draftDigest` (SHA-256 of the reviewed SKILL.md content).
 *   Plain JSON objects serialized by an LLM/worker tool call are structurally rejected.
 */

const HUMAN_CONFIRMATION_BRAND = Symbol('darwin.skillCrystal.humanConfirmation');

export const DEFAULT_CRYSTAL_CONFIG = Object.freeze({
  contour: Object.freeze({ count: 4, turns: 3, spread: 2 }), // spread = max(sessions, days)
  nucleus: Object.freeze({ count: 8, turns: 5, spread: 2 }),
  dormantDays: 14,
  maxOccurrences: 500,
});

export const GENERIC_TERM_BLOCKLIST = Object.freeze(new Set([
  // Chinese generic referring/filler terms
  '这个', '那个', '这些', '那些', '东西', '问题', '事情', '功能', '需求', '方案',
  '项目', '代码', '文件', '错误', '用户', '任务', '测试', '修改', '查看', '运行',
  '帮助', '你好', '谢谢', '大佬', '工作流', '技能',
  // English generic referring/filler terms
  'this', 'that', 'these', 'those', 'thing', 'things', 'issue', 'issues',
  'problem', 'problems', 'feature', 'project', 'code', 'file', 'files',
  'error', 'errors', 'user', 'stuff', 'it', 'task', 'tasks', 'test', 'tests',
  'fix', 'update', 'check', 'run', 'help', 'hello', 'thanks', 'workflow', 'skill',
]));

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

const clampInt = (value, min, max, fallback) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

export function normalizeCrystalConfig(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const gate = (raw, defaults) => {
    const obj = raw && typeof raw === 'object' ? raw : {};
    return {
      count: clampInt(obj.count, 1, 500, defaults.count),
      turns: clampInt(obj.turns, 1, 500, defaults.turns),
      spread: clampInt(obj.spread, 1, 100, defaults.spread),
    };
  };
  const contour = gate(source.contour, DEFAULT_CRYSTAL_CONFIG.contour);
  const nucleus = gate(source.nucleus, DEFAULT_CRYSTAL_CONFIG.nucleus);
  // Nucleus can never be easier to reach than contour.
  nucleus.count = Math.max(nucleus.count, contour.count);
  nucleus.turns = Math.max(nucleus.turns, contour.turns);
  nucleus.spread = Math.max(nucleus.spread, contour.spread);
  return {
    contour,
    nucleus,
    dormantDays: clampInt(source.dormantDays, 1, 3650, DEFAULT_CRYSTAL_CONFIG.dormantDays),
    maxOccurrences: clampInt(source.maxOccurrences, 10, 5000, DEFAULT_CRYSTAL_CONFIG.maxOccurrences),
  };
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

export function normalizeCandidateTerm(raw) {
  if (typeof raw !== 'string') return null;
  let term = raw
    .trim()
    .replace(/^["'“”‘’`《〈【[(\s]+|["'“”‘’`》〉】\])\s]+$/g, '')
    .replace(/\s+/g, ' ');
  if (!term) return null;
  term = term.replace(/[A-Z]+/g, s => s.toLowerCase());
  if (term.length < 2 || term.length > 48) return null;
  if (/^\d+$/.test(term)) return null;
  if (/^[\p{P}\p{S}\s]+$/u.test(term)) return null;
  if (GENERIC_TERM_BLOCKLIST.has(term)) return null;
  return term;
}

export function candidateTermId(normalizedTerm) {
  return `ct_${sha256Hex(normalizedTerm).slice(0, 10)}`;
}

export function toSkillSlug(term) {
  const normalized = String(term ?? '').trim().toLowerCase();
  const ascii = normalized
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (ascii && SAFE_SLUG_RE.test(ascii)) return ascii;
  const suffix = sha256Hex(normalized || 'skill').slice(0, 8);
  return `skill-${suffix}`;
}

export function meetsDispersionGate(metrics, gate) {
  const sessionsCount = Array.isArray(metrics.sessions) ? metrics.sessions.length : Number(metrics.sessions ?? 0);
  const daysCount = Array.isArray(metrics.days) ? metrics.days.length : Number(metrics.days ?? 0);
  const turnsCount = Array.isArray(metrics.turns) ? metrics.turns.length : Number(metrics.turns ?? 0);
  const spread = Math.max(sessionsCount, daysCount);
  return Number(metrics.count ?? 0) >= gate.count && turnsCount >= gate.turns && spread >= gate.spread;
}

export function skillCrystalDir(stateDir) {
  return join(stateDir, 'skill-crystals');
}

export function skillCrystalStatePath(stateDir) {
  return join(skillCrystalDir(stateDir), 'state.json');
}

export function skillCrystalDraftsDir(stateDir) {
  return join(skillCrystalDir(stateDir), 'drafts');
}

function emptyState() {
  return { version: 1, terms: {}, candidates: {}, drafts: {} };
}

function readState(stateDir) {
  const path = skillCrystalStatePath(stateDir);
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Skill crystal state file is corrupted.');
    }
    return {
      version: 1,
      terms: parsed.terms && typeof parsed.terms === 'object' ? parsed.terms : {},
      candidates: parsed.candidates && typeof parsed.candidates === 'object' ? parsed.candidates : {},
      drafts: parsed.drafts && typeof parsed.drafts === 'object' ? parsed.drafts : {},
    };
  } catch (error) {
    if (error.code === 'ENOENT') return emptyState();
    throw error;
  }
}

function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, filePath);
}

function writeState(stateDir, state) {
  writeAtomic(skillCrystalStatePath(stateDir), `${JSON.stringify(state, null, 2)}\n`);
}

function makeId(prefix) {
  return `${prefix}_${randomBytes(5).toString('hex')}`;
}

export function parseSkillFrontmatter(markdown) {
  const match = FRONTMATTER_RE.exec(String(markdown ?? ''));
  if (!match) return { metadata: null, body: String(markdown ?? ''), error: 'Missing YAML frontmatter delimiters.' };
  try {
    const metadata = parseYaml(match[1]);
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      return { metadata: null, body: String(markdown).slice(match[0].length), error: 'YAML frontmatter must be a mapping.' };
    }
    return { metadata, body: String(markdown).slice(match[0].length), error: null };
  } catch (error) {
    return { metadata: null, body: String(markdown).slice(match[0].length), error: error.message };
  }
}

export function validateSkillMarkdown(markdown) {
  const parsed = parseSkillFrontmatter(markdown);
  if (parsed.error) return { valid: false, error: parsed.error, metadata: null };
  const name = typeof parsed.metadata.name === 'string' ? parsed.metadata.name.trim() : '';
  const description = typeof parsed.metadata.description === 'string' ? parsed.metadata.description.trim() : '';
  if (!SAFE_SLUG_RE.test(name)) {
    return { valid: false, error: `Invalid skill slug name: ${JSON.stringify(name)}`, metadata: parsed.metadata };
  }
  if (!description) {
    return { valid: false, error: 'Skill frontmatter requires a non-empty description.', metadata: parsed.metadata };
  }
  return { valid: true, error: null, metadata: parsed.metadata, body: parsed.body };
}

export function renderAdvisorySkillDraft(candidate, options = {}) {
  const slug = options.name ? toSkillSlug(options.name) : toSkillSlug(candidate.term);
  const title = (typeof options.title === 'string' && options.title.trim()) || candidate.term;
  const description = (typeof options.description === 'string' && options.description.trim())
    || `Reusable workflow draft crystallized from repeated observations of "${candidate.term}". Review and refine trigger criteria before promotion.`;
  const allowedTools = Array.isArray(options.allowedTools) && options.allowedTools.length
    ? [...new Set(options.allowedTools.map(t => String(t).trim()).filter(Boolean))]
    : candidate.observedTools?.length
      ? [...candidate.observedTools]
      : ['read', 'grep', 'find'];

  const frontmatter = stringifyYaml({
    name: slug,
    description,
    status: 'advisory-draft',
    'crystal-id': candidate.id,
    'allowed-tools': allowedTools,
  }).trimEnd();

  const steps = Array.isArray(options.steps) && options.steps.length
    ? options.steps.map((step, i) => `${i + 1}. ${String(step).trim()}`)
    : [
      '1. Inspect the relevant repository files and confirm preconditions before modifying state.',
      '2. Execute the repeated workflow steps verified in prior sessions.',
      '3. Run the minimal verification suite and report concrete evidence.',
    ];

  const evidenceLines = [
    `- Candidate term: \`${candidate.term}\``,
    `- Observations: ${candidate.count} across ${candidate.turns.length} turns, ${candidate.sessions.length} sessions, ${candidate.days.length} days`,
    ...candidate.occurrences.slice(-5).map(occ =>
      `- Ref: session=\`${occ.sessionId}\` turn=\`${occ.turnId}\` day=\`${occ.day}\`${occ.summary ? ` — ${occ.summary}` : ''}`),
  ];

  const markdown = [
    '---',
    frontmatter,
    '---',
    '',
    `# ${title}`,
    '',
    '> Advisory skill draft generated by Darwin Skill Crystal. Requires explicit human review and confirmation before installation.',
    '',
    '## When to Use',
    '',
    `- Trigger when handling tasks related to **${candidate.term}**.`,
    '- Do NOT use for unrelated one-off debugging or ad-hoc Q&A.',
    '',
    '## Workflow Steps',
    '',
    ...steps,
    '',
    '## Inputs & Outputs',
    '',
    '- **Inputs**: Specify required target paths, configuration, or identifiers.',
    '- **Outputs**: Specify expected artifacts, checks, or handoff receipts.',
    '',
    '## Verification & Failure Handling',
    '',
    '- Confirm every command or file change with real test/check output.',
    '- On unexpected state or failure, stop and report diagnostics instead of silently falling back.',
    '',
    '## Evidence',
    '',
    ...evidenceLines,
    '',
  ].join('\n');

  const check = validateSkillMarkdown(markdown);
  if (!check.valid) throw new Error(`Generated SKILL.md draft failed validation: ${check.error}`);
  return { slug, markdown };
}

function stripAdvisoryDraftStatus(markdown) {
  const parsed = parseSkillFrontmatter(markdown);
  if (parsed.error) throw new Error(`Cannot promote invalid SKILL.md draft: ${parsed.error}`);
  const promotedMeta = { ...parsed.metadata };
  delete promotedMeta.status;
  const frontmatter = stringifyYaml(promotedMeta).trimEnd();
  return `---\n${frontmatter}\n---\n${parsed.body.replace(/^\r?\n/, '\n')}`;
}

/**
 * Create an unforgeable human confirmation proof for a specific draft + digest.
 * Plain JSON objects (such as LLM tool call arguments) cannot carry the private Symbol.
 */
export function createHumanConfirmation({ draftId, draftDigest, actor = 'human', note = '' } = {}) {
  if (actor !== 'human') {
    throw new Error(`Skill crystal confirmation requires actor="human" (received ${JSON.stringify(actor)}).`);
  }
  if (typeof draftId !== 'string' || !draftId.trim()) {
    throw new Error('Human confirmation requires a non-empty draftId.');
  }
  if (typeof draftDigest !== 'string' || !/^[a-f0-9]{64}$/.test(draftDigest)) {
    throw new Error('Human confirmation requires a valid SHA-256 draftDigest.');
  }
  return Object.freeze({
    [HUMAN_CONFIRMATION_BRAND]: true,
    actor: 'human',
    draftId: draftId.trim(),
    draftDigest,
    note: typeof note === 'string' ? note.trim().slice(0, 500) : '',
    issuedAt: new Date().toISOString(),
  });
}

export function isHumanConfirmation(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && value[HUMAN_CONFIRMATION_BRAND] === true
    && value.actor === 'human'
    && typeof value.draftId === 'string'
    && typeof value.draftDigest === 'string',
  );
}

function assertSafeTargetDir(skillsDir, slug) {
  if (typeof skillsDir !== 'string' || !skillsDir.trim()) {
    throw new Error('Promotion requires a target skillsDir.');
  }
  if (!SAFE_SLUG_RE.test(slug)) {
    throw new Error(`Unsafe skill slug: ${JSON.stringify(slug)}`);
  }
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  const rootStat = lstatSync(skillsDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Target skillsDir must be a real directory, not a symlink.');
  }
  const canonicalRoot = realpathSync(skillsDir);
  const skillDir = join(canonicalRoot, slug);
  const existingDir = lstatSync(skillDir, { throwIfNoEntry: false });
  if (existingDir) {
    if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) {
      throw new Error('Target skill directory cannot be a symlink or non-directory.');
    }
  } else {
    mkdirSync(skillDir, { mode: 0o700 });
  }
  const canonicalSkillDir = realpathSync(skillDir);
  if (relative(canonicalRoot, canonicalSkillDir) !== slug) {
    throw new Error('Target skill directory escaped skillsDir boundary.');
  }
  const skillFile = join(canonicalSkillDir, 'SKILL.md');
  const existingFile = lstatSync(skillFile, { throwIfNoEntry: false });
  if (existingFile && (existingFile.isSymbolicLink() || !existingFile.isFile())) {
    throw new Error('Target SKILL.md cannot be a symlink or non-regular file.');
  }
  return { canonicalRoot, skillDir: canonicalSkillDir, skillFile };
}

function readDraftFileSafe(stateDir, filePath) {
  const draftsRoot = realpathSync(skillCrystalDraftsDir(stateDir));
  const initial = lstatSync(filePath);
  if (initial.isSymbolicLink() || !initial.isFile()) {
    throw new Error('Draft file must be a regular non-symlink file.');
  }
  const canonicalFile = realpathSync(filePath);
  const rel = relative(draftsRoot, canonicalFile);
  if (!rel || rel.startsWith('..') || rel.includes('/') || rel.includes('\\')) {
    throw new Error('Draft file escaped skill-crystals drafts boundary.');
  }
  const fd = openSync(canonicalFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== initial.dev || stat.ino !== initial.ino) {
      throw new Error('Draft file changed while opening.');
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Observer-only interface for runtime / workers.
 * Structurally exposes ZERO confirmation, approval, or skill-install methods.
 */
export function createCrystalObserver({ stateDir, config: rawConfig, now = () => Date.now() } = {}) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new Error('createCrystalObserver requires a non-empty stateDir.');
  }
  const config = normalizeCrystalConfig(rawConfig);

  function recordTurn(terms, occurrence) {
    if (!Array.isArray(terms)) throw new Error('terms must be an array.');
    if (!occurrence || typeof occurrence.sessionId !== 'string' || !occurrence.sessionId.trim()) {
      throw new Error('occurrence.sessionId is required.');
    }
    if (typeof occurrence.turnId !== 'string' || !occurrence.turnId.trim()) {
      throw new Error('occurrence.turnId is required.');
    }
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    const day = typeof occurrence.day === 'string' && DAY_RE.test(occurrence.day)
      ? occurrence.day
      : nowIso.slice(0, 10);
    const sessionId = occurrence.sessionId.trim();
    const turnId = occurrence.turnId.trim();
    const summary = typeof occurrence.summary === 'string' ? occurrence.summary.trim().slice(0, 200) : undefined;
    const tools = Array.isArray(occurrence.tools)
      ? [...new Set(occurrence.tools.map(t => String(t).trim()).filter(Boolean))]
      : [];

    const uniqueTerms = [...new Set(terms.map(normalizeCandidateTerm).filter(Boolean))];
    const state = readState(stateDir);
    const result = { observed: [], contoured: 0, nucleated: [], woken: [] };

    for (const term of uniqueTerms) {
      const id = candidateTermId(term);
      const record = state.terms[id] ?? {
        id,
        term,
        stage: 'observed',
        count: 0,
        turns: [],
        sessions: [],
        days: [],
        occurrences: [],
        observedTools: [],
        crystalId: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      // Anti-burst rule: same term repeating within the same (session, turn) counts once.
      const turnKey = `${sessionId}:${turnId}`;
      if (record.turns.includes(turnKey)) continue;

      record.count += 1;
      record.turns.push(turnKey);
      if (!record.sessions.includes(sessionId)) record.sessions.push(sessionId);
      if (!record.days.includes(day)) record.days.push(day);
      if (record.occurrences.length < config.maxOccurrences) {
        record.occurrences.push({ sessionId, turnId, day, ...(summary ? { summary } : {}) });
      }
      if (tools.length) {
        record.observedTools = [...new Set([...(record.observedTools ?? []), ...tools])];
      }
      record.updatedAt = nowIso;
      result.observed.push(term);

      if (record.stage === 'nucleus' && record.crystalId && state.candidates[record.crystalId]) {
        const candidate = state.candidates[record.crystalId];
        candidate.count = record.count;
        candidate.turns = [...record.turns];
        candidate.sessions = [...record.sessions];
        candidate.days = [...record.days];
        candidate.occurrences = [...record.occurrences];
        candidate.observedTools = [...record.observedTools];
        candidate.updatedAt = nowIso;
        if (candidate.dormant) {
          candidate.dormant = false;
          result.woken.push({ ...candidate });
        }
      } else {
        if (record.stage === 'observed' && meetsDispersionGate(record, config.contour)) {
          record.stage = 'contour';
          result.contoured += 1;
        }
        if (record.stage === 'contour' && meetsDispersionGate(record, config.nucleus)) {
          record.stage = 'nucleus';
          const crystalId = makeId('cry');
          const candidate = {
            id: crystalId,
            termId: record.id,
            term: record.term,
            stage: 'nucleus',
            dormant: false,
            count: record.count,
            turns: [...record.turns],
            sessions: [...record.sessions],
            days: [...record.days],
            occurrences: [...record.occurrences],
            observedTools: [...record.observedTools],
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          record.crystalId = crystalId;
          state.candidates[crystalId] = candidate;
          result.nucleated.push({ ...candidate });
        }
      }

      state.terms[id] = record;
    }

    if (result.observed.length > 0) {
      writeState(stateDir, state);
    }
    return result;
  }

  function sweepDormant(referenceNow = now()) {
    const cutoff = referenceNow - config.dormantDays * 24 * 3600_000;
    const state = readState(stateDir);
    const putToSleep = [];
    for (const candidate of Object.values(state.candidates)) {
      if (candidate.stage === 'nucleus' && !candidate.dormant && Date.parse(candidate.updatedAt) <= cutoff) {
        candidate.dormant = true;
        putToSleep.push(candidate.id);
      }
    }
    if (putToSleep.length > 0) writeState(stateDir, state);
    return putToSleep;
  }

  function contourCount() {
    const state = readState(stateDir);
    return Object.values(state.terms).filter(t => t.stage === 'contour').length;
  }

  function listTerms({ stage } = {}) {
    const state = readState(stateDir);
    const items = Object.values(state.terms);
    return stage ? items.filter(t => t.stage === stage) : items;
  }

  function listNuclei({ includeDormant = false } = {}) {
    const state = readState(stateDir);
    return Object.values(state.candidates).filter(c => includeDormant || !c.dormant);
  }

  function createDraft(crystalId, options = {}) {
    const state = readState(stateDir);
    const candidate = state.candidates[crystalId];
    if (!candidate || candidate.stage !== 'nucleus') {
      throw new Error(`Cannot create skill draft: candidate ${JSON.stringify(crystalId)} has not reached nucleus stage.`);
    }
    const { slug, markdown } = renderAdvisorySkillDraft(candidate, options);
    const draftId = makeId('skd');
    const draftPath = join(skillCrystalDraftsDir(stateDir), `${draftId}.md`);
    writeAtomic(draftPath, markdown);
    const nowIso = new Date(now()).toISOString();
    const draft = {
      id: draftId,
      crystalId: candidate.id,
      term: candidate.term,
      slug,
      path: draftPath,
      digest: sha256Hex(markdown),
      reviewState: 'pending_review',
      createdAt: nowIso,
      updatedAt: nowIso,
      confirmedAt: null,
      dismissedAt: null,
      promotedPath: null,
    };
    state.drafts[draftId] = draft;
    writeState(stateDir, state);
    return { ...draft, content: markdown };
  }

  function listDrafts({ reviewState } = {}) {
    const state = readState(stateDir);
    const drafts = Object.values(state.drafts);
    return reviewState ? drafts.filter(d => d.reviewState === reviewState) : drafts;
  }

  function getDraft(draftId) {
    const state = readState(stateDir);
    const draft = state.drafts[draftId];
    if (!draft) return null;
    const content = readDraftFileSafe(stateDir, draft.path);
    return { ...draft, content };
  }

  return Object.freeze({
    config,
    recordTurn,
    sweepDormant,
    contourCount,
    listTerms,
    listNuclei,
    createDraft,
    listDrafts,
    getDraft,
  });
}

/**
 * Human-facing review & promotion surface.
 * Promotion to `skillsDir` is ONLY reachable here and strictly verifies an
 * unforgeable human confirmation proof bound to the exact reviewed draft digest.
 */
export function createCrystalReviewer({ stateDir, skillsDir, now = () => Date.now() } = {}) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new Error('createCrystalReviewer requires a non-empty stateDir.');
  }

  function listPendingDrafts() {
    const state = readState(stateDir);
    return Object.values(state.drafts).filter(d => d.reviewState === 'pending_review');
  }

  function getDraft(draftId) {
    const state = readState(stateDir);
    const draft = state.drafts[draftId];
    if (!draft) return null;
    const content = readDraftFileSafe(stateDir, draft.path);
    return { ...draft, content };
  }

  function issueHumanConfirmation(draftId, { actor = 'human', note = '' } = {}) {
    const draft = getDraft(draftId);
    if (!draft) throw new Error(`Skill draft not found: ${draftId}`);
    const actualDigest = sha256Hex(draft.content);
    if (actualDigest !== draft.digest) {
      throw new Error('Skill draft content digest does not match recorded state.');
    }
    return createHumanConfirmation({ draftId: draft.id, draftDigest: actualDigest, actor, note });
  }

  function confirmDraft(draftId, confirmation, { targetSkillsDir = skillsDir } = {}) {
    if (!isHumanConfirmation(confirmation)) {
      throw new Error('Skill promotion rejected: valid human confirmation token is required (auto-approval is structurally disabled).');
    }
    if (confirmation.draftId !== draftId) {
      throw new Error('Skill promotion rejected: confirmation draftId mismatch.');
    }

    const state = readState(stateDir);
    const draft = state.drafts[draftId];
    if (!draft) throw new Error(`Skill draft not found: ${draftId}`);
    if (draft.reviewState !== 'pending_review') {
      throw new Error(`Skill draft ${draftId} is not pending review (state=${draft.reviewState}).`);
    }
    const candidate = state.candidates[draft.crystalId];
    if (!candidate || candidate.stage !== 'nucleus') {
      throw new Error('Skill promotion rejected: backing candidate is not a valid nucleus.');
    }

    const rawContent = readDraftFileSafe(stateDir, draft.path);
    const actualDigest = sha256Hex(rawContent);
    if (actualDigest !== draft.digest || actualDigest !== confirmation.draftDigest) {
      throw new Error('Skill promotion rejected: draft content changed after review.');
    }

    const promotedContent = stripAdvisoryDraftStatus(rawContent);
    const validation = validateSkillMarkdown(promotedContent);
    if (!validation.valid) {
      throw new Error(`Skill promotion rejected: ${validation.error}`);
    }

    const slug = validation.metadata.name.trim();
    const { skillFile } = assertSafeTargetDir(targetSkillsDir, slug);
    writeAtomic(skillFile, promotedContent);

    const nowIso = new Date(now()).toISOString();
    draft.reviewState = 'confirmed';
    draft.confirmedAt = nowIso;
    draft.updatedAt = nowIso;
    draft.promotedPath = skillFile;
    if (confirmation.note) draft.reviewNote = confirmation.note;
    writeState(stateDir, state);

    return { ...draft, promotedContent };
  }

  function dismissDraft(draftId, confirmation) {
    if (!isHumanConfirmation(confirmation)) {
      throw new Error('Skill dismissal rejected: valid human confirmation token is required.');
    }
    if (confirmation.draftId !== draftId) {
      throw new Error('Skill dismissal rejected: confirmation draftId mismatch.');
    }

    const state = readState(stateDir);
    const draft = state.drafts[draftId];
    if (!draft) throw new Error(`Skill draft not found: ${draftId}`);
    if (draft.reviewState !== 'pending_review') {
      throw new Error(`Skill draft ${draftId} is not pending review (state=${draft.reviewState}).`);
    }
    if (confirmation.draftDigest !== draft.digest) {
      throw new Error('Skill dismissal rejected: confirmation draftDigest mismatch.');
    }

    const nowIso = new Date(now()).toISOString();
    draft.reviewState = 'dismissed';
    draft.dismissedAt = nowIso;
    draft.updatedAt = nowIso;
    if (confirmation.note) draft.reviewNote = confirmation.note;

    const candidate = state.candidates[draft.crystalId];
    if (candidate) {
      candidate.dormant = true;
      candidate.updatedAt = nowIso;
    }
    writeState(stateDir, state);
    return { ...draft };
  }

  return Object.freeze({
    listPendingDrafts,
    getDraft,
    issueHumanConfirmation,
    confirmDraft,
    dismissDraft,
  });
}
