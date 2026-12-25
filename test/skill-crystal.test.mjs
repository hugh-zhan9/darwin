import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  DEFAULT_CRYSTAL_CONFIG,
  createCrystalObserver,
  createCrystalReviewer,
  createHumanConfirmation,
  isHumanConfirmation,
  meetsDispersionGate,
  normalizeCandidateTerm,
  normalizeCrystalConfig,
  parseSkillFrontmatter,
  toSkillSlug,
  validateSkillMarkdown,
} from '../src/skill-crystal.mjs';
import { loadDarwinSkills } from '../src/darwin-workflow-bridge.mjs';

function makeTempDirs(t) {
  const root = mkdtempSync(join(tmpdir(), 'darwin-skill-crystal-test-'));
  const stateDir = join(root, 'state');
  const homeDir = join(root, 'home');
  const skillsDir = join(homeDir, '.darwin', 'skills');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, stateDir, homeDir, skillsDir };
}

test('normalization, generic-word blocklist, slugging, and config clamping', () => {
  // Generic words blocked
  for (const generic of ['这个', '那个', '问题', '功能', '代码', 'this', 'thing', 'code', 'issue', 'fix', 'workflow', 'skill']) {
    assert.equal(normalizeCandidateTerm(generic), null, `expected generic term to be rejected: ${generic}`);
  }
  // Invalid shapes rejected
  assert.equal(normalizeCandidateTerm('a'), null);
  assert.equal(normalizeCandidateTerm('12345'), null);
  assert.equal(normalizeCandidateTerm('---!!!'), null);
  assert.equal(normalizeCandidateTerm('x'.repeat(49)), null);
  assert.equal(normalizeCandidateTerm(null), null);

  // Valid terms normalized cleanly
  assert.equal(normalizeCandidateTerm('  "Deploy Staging"  '), 'deploy staging');
  assert.equal(normalizeCandidateTerm('《飞书文档发布》'), '飞书文档发布');
  assert.equal(normalizeCandidateTerm('  Release   Smoke  Check '), 'release smoke check');

  // Safe slugs
  assert.equal(toSkillSlug('Deploy Staging'), 'deploy-staging');
  assert.match(toSkillSlug('飞书文档发布'), /^skill-[0-9a-f]{8}$/);
  assert.equal(toSkillSlug('../../etc/passwd'), 'etc-passwd'); // no traversal characters

  // Nucleus gates are clamped >= contour gates
  const cfg = normalizeCrystalConfig({
    contour: { count: 6, turns: 4, spread: 3 },
    nucleus: { count: 2, turns: 1, spread: 1 },
  });
  assert.deepEqual(cfg.nucleus, { count: 6, turns: 4, spread: 3 });
  assert.equal(DEFAULT_CRYSTAL_CONFIG.dormantDays, 14);
  assert.equal(meetsDispersionGate({ count: 4, turns: ['t1', 't2', 't3', 't4'], sessions: ['s1'], days: ['2026-12-24'] }, DEFAULT_CRYSTAL_CONFIG.contour), false);
  assert.equal(meetsDispersionGate({ count: 4, turns: ['t1', 't2', 't3', 't4'], sessions: ['s1', 's2'], days: ['2026-12-24'] }, DEFAULT_CRYSTAL_CONFIG.contour), true);
});

test('dispersion-gated progression observed -> contour -> nucleus with anti-burst and dormant decay/wake', t => {
  const { stateDir } = makeTempDirs(t);
  let clock = Date.UTC(2026, 11, 1, 9, 0, 0);
  const observer = createCrystalObserver({ stateDir, now: () => clock });

  // Anti-burst: same term repeated 5 times in one turn counts ONCE
  const r1 = observer.recordTurn(
    ['deploy staging', 'Deploy Staging', 'DEPLOY STAGING', 'this', '问题'],
    { sessionId: 's1', turnId: 't1', day: '2026-12-01', tools: ['bash', 'read'] },
  );
  assert.deepEqual(r1.observed, ['deploy staging']);
  assert.equal(r1.contoured, 0);
  assert.equal(r1.nucleated.length, 0);

  // Calling recordTurn again with the exact same (sessionId, turnId) does NOT inflate counts
  observer.recordTurn(['deploy staging'], { sessionId: 's1', turnId: 't1', day: '2026-12-01' });
  assert.equal(observer.listTerms()[0].count, 1);

  // Distinct sessions reusing per-session turnId ('turn-1') MUST both count
  observer.recordTurn(['per-session-turn-test'], { sessionId: 'sess-a', turnId: 'turn-1', day: '2026-12-01' });
  observer.recordTurn(['per-session-turn-test'], { sessionId: 'sess-b', turnId: 'turn-1', day: '2026-12-01' });
  const sharedTurnTerm = observer.listTerms().find(item => item.term === 'per-session-turn-test');
  assert.equal(sharedTurnTerm.count, 2);
  assert.equal(sharedTurnTerm.turns.length, 2);
  assert.deepEqual(sharedTurnTerm.sessions, ['sess-a', 'sess-b']);

  // 8 turns all inside ONE session on ONE day -> spread = max(1, 1) = 1 < 2 => stays observed!
  for (let i = 2; i <= 8; i++) {
    observer.recordTurn(['deploy staging'], { sessionId: 's1', turnId: `t${i}`, day: '2026-12-01' });
  }
  assert.equal(observer.listTerms()[0].stage, 'observed');
  assert.equal(observer.contourCount(), 0);
  assert.equal(observer.listNuclei().length, 0);

  // Now test fresh term progressing cleanly observed -> contour -> nucleus across sessions/days
  // Turns 1-3 in s1/d1 -> observed
  for (let i = 1; i <= 3; i++) {
    observer.recordTurn(['release smoke check'], { sessionId: 's1', turnId: `rs-${i}`, day: '2026-12-01', tools: ['read'] });
  }
  assert.equal(observer.listTerms({ stage: 'contour' }).length, 0);

  // Turn 4 in s2/d1 -> count=4, turns=4, spread=max(2,1)=2 -> reaches CONTOUR (not nucleus yet!)
  const contourStep = observer.recordTurn(['release smoke check'], { sessionId: 's2', turnId: 'rs-4', day: '2026-12-01', tools: ['bash'] });
  assert.equal(contourStep.contoured, 1);
  assert.equal(contourStep.nucleated.length, 0);
  assert.equal(observer.contourCount(), 1);
  assert.equal(observer.listNuclei().length, 0);

  // Cannot create draft before nucleus stage
  const contourTerm = observer.listTerms({ stage: 'contour' })[0];
  assert.throws(() => observer.createDraft(contourTerm.id), /not reached nucleus/);

  // Turns 5-7 -> still contour (count=7 < 8)
  for (let i = 5; i <= 7; i++) {
    const r = observer.recordTurn(['release smoke check'], { sessionId: 's2', turnId: `rs-${i}`, day: '2026-12-02' });
    assert.equal(r.nucleated.length, 0);
  }

  // Turn 8 -> reaches NUCLEUS (count=8, turns=8, spread=max(2,2)=2)
  const nucStep = observer.recordTurn(['release smoke check'], {
    sessionId: 's2',
    turnId: 'rs-8',
    day: '2026-12-02',
    summary: 'Verified smoke endpoints',
    tools: ['grep'],
  });
  assert.equal(nucStep.nucleated.length, 1);
  const nucleus = nucStep.nucleated[0];
  assert.equal(nucleus.stage, 'nucleus');
  assert.equal(nucleus.dormant, false);
  assert.equal(nucleus.count, 8);
  assert.equal(nucleus.occurrences.length, 8);
  assert.deepEqual(nucleus.observedTools.sort(), ['bash', 'grep', 'read']);

  // Dormant decay after 14 idle days
  clock += 15 * 24 * 3600_000;
  const slept = observer.sweepDormant();
  assert.deepEqual(slept, [nucleus.id]);
  assert.equal(observer.listNuclei().length, 0);
  assert.equal(observer.listNuclei({ includeDormant: true }).length, 1);

  // Reappearance wakes dormant nucleus
  const wokenStep = observer.recordTurn(['release smoke check'], { sessionId: 's3', turnId: 'rs-9', day: '2026-12-16' });
  assert.equal(wokenStep.woken.length, 1);
  assert.equal(wokenStep.woken[0].id, nucleus.id);
  assert.equal(wokenStep.woken[0].dormant, false);
  assert.equal(observer.listNuclei().length, 1);
});

test('advisory SKILL.md drafts have valid YAML frontmatter and structurally block LLM/worker auto-approval', t => {
  const { stateDir, homeDir, skillsDir } = makeTempDirs(t);
  const observer = createCrystalObserver({
    stateDir,
    config: { contour: { count: 2, turns: 2, spread: 2 }, nucleus: { count: 3, turns: 3, spread: 2 } },
  });
  const reviewer = createCrystalReviewer({ stateDir, skillsDir });

  // Structural capability check: observer has NO approval or install methods
  for (const forbiddenMethod of ['confirm', 'confirmDraft', 'dismissDraft', 'promote', 'install', 'issueHumanConfirmation']) {
    assert.equal(observer[forbiddenMethod], undefined, `observer must not expose ${forbiddenMethod}`);
  }

  // Crystallize a workflow
  observer.recordTurn(['canary rollout check'], { sessionId: 's1', turnId: 't1', day: '2026-12-20', tools: ['read', 'bash'] });
  observer.recordTurn(['canary rollout check'], { sessionId: 's2', turnId: 't2', day: '2026-12-21' });
  const nuc = observer.recordTurn(['canary rollout check'], { sessionId: 's2', turnId: 't3', day: '2026-12-22' }).nucleated[0];

  // Create advisory draft with tricky YAML punctuation (`: ` in description)
  const draft = observer.createDraft(nuc.id, {
    description: 'Trigger: canary rollout, health verification: run smoke checks before traffic shift',
    steps: ['Check error rate metrics', 'Verify canary pod health', 'Shift traffic incrementally'],
  });
  assert.equal(draft.reviewState, 'pending_review');
  assert.equal(existsSync(draft.path), true);
  assert.equal(existsSync(join(skillsDir, 'canary-rollout-check', 'SKILL.md')), false);

  // Validate YAML frontmatter & required sections
  const parsed = parseSkillFrontmatter(draft.content);
  assert.equal(parsed.error, null);
  assert.equal(parsed.metadata.name, 'canary-rollout-check');
  assert.equal(parsed.metadata.status, 'advisory-draft');
  assert.equal(parsed.metadata['crystal-id'], nuc.id);
  assert.equal(validateSkillMarkdown(draft.content).valid, true);
  assert.match(draft.content, /## When to Use/);
  assert.match(draft.content, /## Workflow Steps/);
  assert.match(draft.content, /## Verification & Failure Handling/);
  assert.match(draft.content, /## Evidence/);

  // Structural rejection of non-human / forged / JSON-serialized approvals
  assert.throws(() => createHumanConfirmation({ draftId: draft.id, draftDigest: draft.digest, actor: 'llm' }), /actor="human"/);
  assert.throws(() => createHumanConfirmation({ draftId: draft.id, draftDigest: draft.digest, actor: 'worker' }), /actor="human"/);
  assert.throws(() => createHumanConfirmation({ draftId: draft.id, draftDigest: draft.digest, actor: 'agent' }), /actor="human"/);

  const forgedPlainJson = { actor: 'human', draftId: draft.id, draftDigest: draft.digest, confirmed: true };
  assert.equal(isHumanConfirmation(forgedPlainJson), false);
  assert.throws(() => reviewer.confirmDraft(draft.id, forgedPlainJson), /human confirmation token is required/);
  assert.throws(() => reviewer.confirmDraft(draft.id, null), /human confirmation token is required/);
  assert.throws(() => reviewer.confirmDraft(draft.id, true), /human confirmation token is required/);

  // Even JSON-round-tripped real confirmation loses private Symbol brand and is rejected
  const realConfirm = reviewer.issueHumanConfirmation(draft.id, { note: 'Reviewed by human owner' });
  assert.equal(isHumanConfirmation(realConfirm), true);
  const serializedCopy = JSON.parse(JSON.stringify(realConfirm));
  assert.equal(isHumanConfirmation(serializedCopy), false);
  assert.throws(() => reviewer.confirmDraft(draft.id, serializedCopy), /human confirmation token is required/);

  // Wrong draftId rejected
  const wrongIdConfirm = createHumanConfirmation({ draftId: 'skd_other', draftDigest: draft.digest, actor: 'human' });
  assert.throws(() => reviewer.confirmDraft(draft.id, wrongIdConfirm), /draftId mismatch/);

  // TOCTOU tamper detection: modifying draft after confirmation is issued blocks promotion
  const originalContent = readFileSync(draft.path, 'utf8');
  writeFileSync(draft.path, `${originalContent}\n<!-- injected by worker -->\n`);
  assert.throws(() => reviewer.confirmDraft(draft.id, realConfirm), /content changed after review/);
  writeFileSync(draft.path, originalContent); // restore exact reviewed content

  // Explicit human confirmation succeeds and writes loadable SKILL.md
  const promoted = reviewer.confirmDraft(draft.id, realConfirm);
  assert.equal(promoted.reviewState, 'confirmed');
  assert.equal(promoted.promotedPath, join(realpathSync(skillsDir), 'canary-rollout-check', 'SKILL.md'));
  assert.equal(existsSync(promoted.promotedPath), true);

  // Promoted SKILL.md strips advisory-draft status and is natively loaded by Darwin
  const promotedRaw = readFileSync(promoted.promotedPath, 'utf8');
  const promotedFrontmatter = parseYaml(promotedRaw.match(/^---\n([\s\S]*?)\n---/)[1]);
  assert.equal(promotedFrontmatter.status, undefined);
  assert.equal(promotedFrontmatter.name, 'canary-rollout-check');
  const loaded = loadDarwinSkills({ cwd: homeDir, homeDir });
  assert.ok(loaded.some(s => s.name === 'canary-rollout-check'));

  // Re-confirming already confirmed draft is rejected
  assert.throws(() => reviewer.confirmDraft(draft.id, realConfirm), /not pending review/);
});

test('dismissDraft marks draft dismissed, puts nucleus dormant, and rejects symlink target escape', t => {
  const { root, stateDir, skillsDir } = makeTempDirs(t);
  const observer = createCrystalObserver({
    stateDir,
    config: { contour: { count: 2, turns: 2, spread: 2 }, nucleus: { count: 2, turns: 2, spread: 2 } },
  });
  const reviewer = createCrystalReviewer({ stateDir, skillsDir });

  // Dismiss flow
  observer.recordTurn(['weekly triage notes'], { sessionId: 's1', turnId: 't1', day: '2026-12-20' });
  const nuc1 = observer.recordTurn(['weekly triage notes'], { sessionId: 's2', turnId: 't2', day: '2026-12-21' }).nucleated[0];
  const draft1 = observer.createDraft(nuc1.id);
  const dismissProof = reviewer.issueHumanConfirmation(draft1.id, { note: 'Too noisy' });
  const dismissed = reviewer.dismissDraft(draft1.id, dismissProof);
  assert.equal(dismissed.reviewState, 'dismissed');
  assert.equal(observer.listNuclei().length, 0);
  assert.equal(reviewer.listPendingDrafts().length, 0);
  assert.throws(() => reviewer.confirmDraft(draft1.id, dismissProof), /not pending review/);

  // Symlink target rejection
  observer.recordTurn(['symlink escape check'], { sessionId: 's1', turnId: 't3', day: '2026-12-20' });
  const nuc2 = observer.recordTurn(['symlink escape check'], { sessionId: 's2', turnId: 't4', day: '2026-12-21' }).nucleated[0];
  const draft2 = observer.createDraft(nuc2.id);
  const outsideDir = join(root, 'outside');
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });
  symlinkSync(outsideDir, join(skillsDir, 'symlink-escape-check'));

  const proof2 = reviewer.issueHumanConfirmation(draft2.id);
  assert.throws(() => reviewer.confirmDraft(draft2.id, proof2), /cannot be a symlink/);
  assert.equal(existsSync(join(outsideDir, 'SKILL.md')), false);
});
