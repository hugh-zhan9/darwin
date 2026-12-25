import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkDiffAgainstPostmortems,
  loadPostmortems,
  matchesFilePattern,
  parsePostmortemDocument,
  parseUnifiedDiff,
} from '../scripts/postmortem-check.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = join(repoRoot, 'scripts', 'postmortem-check.mjs');
const repoPostmortemDir = join(repoRoot, 'docs', 'postmortem');

function initTempGitRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'darwin-pm-check-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@darwin.local');
  git('config', 'user.name', 'Darwin Test');
  cpSync(repoPostmortemDir, join(dir, 'docs', 'postmortem'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'evolution.mjs'), 'export function status() { return "idle"; }\n');
  writeFileSync(join(dir, 'src', 'artifacts.mjs'), 'export function readSafe() { return null; }\n');
  writeFileSync(join(dir, 'src', 'store.mjs'), 'export function updateRow() { return 1; }\n');
  writeFileSync(join(dir, 'src', 'clean.mjs'), 'export const ok = true;\n');
  git('add', '.');
  git('commit', '-m', 'init baseline');
  return { dir, git };
}

test('loads real docs/postmortem entries with valid schema and runs cleanly against repository history', () => {
  const postmortems = loadPostmortems(repoPostmortemDir);
  assert.ok(postmortems.length >= 3, `expected at least 3 postmortems, got ${postmortems.length}`);
  assert.deepEqual(postmortems.map(p => p.id), ['PM-001', 'PM-002', 'PM-003']);
  for (const pm of postmortems) {
    assert.match(pm.severity, /^P[0-3]$/);
    assert.ok(pm.files.length > 0);
    assert.ok(pm.antiPatterns.length > 0);
    assert.ok(pm.lesson.length > 10);
  }

  // Run CLI against real repo HEAD~3..HEAD with --json
  const run = spawnSync(process.execPath, [scriptPath, 'HEAD~3', 'HEAD', '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, `expected exit 0 on repo itself, stderr: ${run.stderr}\nstdout: ${run.stdout}`);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.mode, 'range');
  assert.equal(report.postmortemsLoaded, postmortems.length);
  assert.equal(report.violations.length, 0);
});

test('pure helpers match file globs/prefixes, parse unified diffs, and reject malformed postmortems', () => {
  assert.equal(matchesFilePattern('src/evolution.mjs', 'src/evolution.mjs'), true);
  assert.equal(matchesFilePattern('packages/god-workflow/room2/runner.mjs', 'packages/god-workflow/'), true);
  assert.equal(matchesFilePattern('src/agents/foo.mjs', 'src/**/*.mjs'), true);
  assert.equal(matchesFilePattern('test/foo.mjs', 'src/**/*.mjs'), false);

  const parsed = parseUnifiedDiff([
    'diff --git a/src/foo.mjs b/src/foo.mjs',
    '--- a/src/foo.mjs',
    '+++ b/src/foo.mjs',
    '@@ -1,0 +2,2 @@',
    '+const a = 1;',
    '+const b = 2;',
  ].join('\n'));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].file, 'src/foo.mjs');
  assert.deepEqual(parsed[0].addedLines, [
    { line: 2, text: 'const a = 1;' },
    { line: 3, text: 'const b = 2;' },
  ]);

  // Malformed frontmatter / invalid regex fails closed
  assert.throws(() => parsePostmortemDocument('# no frontmatter', 'bad.md'), /missing YAML frontmatter/);
  assert.throws(() => parsePostmortemDocument([
    '---',
    'id: PM-999',
    'title: Broken regex',
    'severity: P1',
    'lesson: Keep regex valid',
    'antiPatterns:',
    '  - id: bad-re',
    '    pattern: "[unclosed"',
    '---',
  ].join('\n'), 'bad-re.md'), /invalid regex/);

  // Changes inside docs/postmortem/ do not self-trigger
  const pms = loadPostmortems(repoPostmortemDir);
  const selfDiff = [
    'diff --git a/docs/postmortem/004-example.md b/docs/postmortem/004-example.md',
    '--- /dev/null',
    '+++ b/docs/postmortem/004-example.md',
    '@@ -0,0 +1,1 @@',
    '+catch (e) { return true; }',
  ].join('\n');
  const res = checkDiffAgainstPostmortems(selfDiff, pms);
  assert.equal(res.ok, true);
  assert.equal(res.filesScanned, 0);
});

test('detects PM-001, PM-002, and PM-003 violations in --staged and range modes with exact line numbers', t => {
  const { dir, git } = initTempGitRepo(t);

  // 1. Clean change to unrelated file -> exit 0, zero warnings
  writeFileSync(join(dir, 'src', 'clean.mjs'), 'export const ok = true;\nexport const extra = 42;\n');
  git('add', 'src/clean.mjs');
  let run = spawnSync(process.execPath, [scriptPath, '--staged', '--json', '--cwd', dir], { encoding: 'utf8' });
  assert.equal(run.status, 0);
  let report = JSON.parse(run.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.mode, 'staged');
  assert.equal(report.violations.length, 0);
  assert.equal(report.warnings.length, 0);

  // 2. Clean change touching protected file -> exit 0 with touched_file warning (exit 1 under --strict)
  writeFileSync(join(dir, 'src', 'evolution.mjs'), 'export function status() { return "idle"; }\nexport const note = "safe";\n');
  git('add', 'src/evolution.mjs');
  run = spawnSync(process.execPath, [scriptPath, '--staged', '--json', '--cwd', dir], { encoding: 'utf8' });
  assert.equal(run.status, 0);
  report = JSON.parse(run.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.violations.length, 0);
  assert.ok(report.warnings.some(w => w.kind === 'touched_file' && w.postmortemId === 'PM-001' && w.file === 'src/evolution.mjs'));

  const strictRun = spawnSync(process.execPath, [scriptPath, '--staged', '--strict', '--json', '--cwd', dir], { encoding: 'utf8' });
  assert.equal(strictRun.status, 1);

  // 3. PM-001 violation: coercing unknown -> completed & silent catch returning true
  writeFileSync(join(dir, 'src', 'evolution.mjs'), [
    'export function badRecover(row) {',
    "  const next = row.state === 'unknown' ? 'completed' : row.state;",
    '  try { return next; } catch { return true; }',
    '}',
    '',
  ].join('\n'));
  // 4. PM-002 violation: statSync in hardened reader & unbounded join read
  writeFileSync(join(dir, 'src', 'artifacts.mjs'), [
    "import { statSync, readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    'export function unsafeRead(root, input) {',
    '  statSync(join(root, input));',
    '  return readFileSync(join(root, input), "utf8");',
    '}',
    '',
  ].join('\n'));
  // 5. PM-003 violation: spread save without revision & SQL update without AND revision=?
  writeFileSync(join(dir, 'src', 'store.mjs'), [
    'export function clobber(store, row, db) {',
    "  store.saveEvolution({ ...row, state: 'failed' });",
    "  db.prepare('UPDATE wb_rooms SET data=? WHERE id=?').run('{}', row.id);",
    '}',
    '',
  ].join('\n'));

  git('add', 'src/evolution.mjs', 'src/artifacts.mjs', 'src/store.mjs');
  run = spawnSync(process.execPath, [scriptPath, '--staged', '--json', '--cwd', dir], { encoding: 'utf8' });
  assert.equal(run.status, 1, `expected exit 1 on violations, stdout: ${run.stdout}`);
  report = JSON.parse(run.stdout);
  assert.equal(report.ok, false);

  const ruleIds = new Set(report.violations.map(v => `${v.postmortemId}/${v.ruleId}`));
  assert.ok(ruleIds.has('PM-001/coerce-unknown-to-success'), [...ruleIds].join(', '));
  assert.ok(ruleIds.has('PM-001/silent-catch-returns-success'), [...ruleIds].join(', '));
  assert.ok(ruleIds.has('PM-002/stat-follows-symlinks'), [...ruleIds].join(', '));
  assert.ok(ruleIds.has('PM-002/unbounded-untrusted-path-read'), [...ruleIds].join(', '));
  assert.ok(ruleIds.has('PM-003/spread-save-without-revision'), [...ruleIds].join(', '));
  assert.ok(ruleIds.has('PM-003/sql-update-versioned-table-without-cas'), [...ruleIds].join(', '));

  // Verify exact line number tracking
  const statViolation = report.violations.find(v => v.ruleId === 'stat-follows-symlinks');
  assert.equal(statViolation.file, 'src/artifacts.mjs');
  assert.equal(statViolation.line, 4);

  // Commit and test both two-arg (HEAD~1 HEAD) and single-arg (HEAD~1..HEAD) range modes
  git('commit', '-m', 'introduce bad patterns');
  const rangeRun = spawnSync(process.execPath, [scriptPath, 'HEAD~1', 'HEAD', '--cwd', dir], { encoding: 'utf8' });
  assert.equal(rangeRun.status, 1);
  assert.match(rangeRun.stdout, /PM-001\/coerce-unknown-to-success/);
  assert.match(rangeRun.stdout, /PM-002\/stat-follows-symlinks/);
  assert.match(rangeRun.stdout, /PM-003\/spread-save-without-revision/);

  const dotRangeRun = spawnSync(process.execPath, [scriptPath, 'HEAD~1..HEAD', '--json', '--cwd', dir], { encoding: 'utf8' });
  assert.equal(dotRangeRun.status, 1);
  const dotReport = JSON.parse(dotRangeRun.stdout);
  assert.equal(dotReport.ok, false);
  assert.equal(dotReport.baseRef, 'HEAD~1..HEAD');
  assert.equal(dotReport.headRef, null);

  const dotTextRun = spawnSync(process.execPath, [scriptPath, 'HEAD~1..HEAD', '--cwd', dir], { encoding: 'utf8' });
  assert.equal(dotTextRun.status, 1);
  assert.match(dotTextRun.stdout, /Postmortem check \(range HEAD~1\.\.HEAD\):/);
  assert.doesNotMatch(dotTextRun.stdout, /HEAD~1\.\.HEAD\.\.HEAD/);
});
