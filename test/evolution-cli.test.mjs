import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { createRearviewLedger } from '../src/rearview.mjs';
import { createCrystalObserver, skillCrystalStatePath } from '../src/skill-crystal.mjs';
import { createTraceLogger, extractCrystalTermsFromTurn, sanitizeCrystalTag } from '../src/darwin-trace.mjs';
import { evaluateEvolutionPostmortems } from '../src/evolution-policy.mjs';
import { evolutionGit } from '../src/evolution-repository.mjs';
import { loadDarwinSkills } from '../src/darwin-workflow-bridge.mjs';
import { managementFixture } from './fixtures/management.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const darwinBin = join(repoRoot, 'bin', 'darwin.mjs');
const cliEntry = join(repoRoot, 'src', 'cli.mjs');
const repoPostmortemDir = join(repoRoot, 'docs', 'postmortem');

function makeTempDir(t, prefix = 'darwin-evolve-cli-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runNode(scriptPath, args, { cwd = repoRoot, env = {} } = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 15000,
  });
}

function initGitRepoWithPostmortems(t) {
  const dir = makeTempDir(t, 'darwin-pm-cli-');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-b', 'main');
  rmSync(join(dir, '.git/hooks'), { recursive: true, force: true });
  mkdirSync(join(dir, '.git/hooks'));
  git('config', 'user.email', 'test@darwin.local');
  git('config', 'user.name', 'Darwin Test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', join(dir, '.git/hooks'));
  cpSync(repoPostmortemDir, join(dir, 'docs', 'postmortem'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'evolution.mjs'), 'export function status() { return "idle"; }\n');
  writeFileSync(join(dir, 'src', 'artifacts.mjs'), 'export function readSafe() { return null; }\n');
  writeFileSync(join(dir, 'src', 'clean.mjs'), 'export const ok = true;\n');
  git('add', '.');
  git('commit', '-m', 'baseline');
  return { dir, git };
}

test('CLI --help on both bin/darwin.mjs and src/cli.mjs lists rearview, crystal, and postmortem-check', () => {
  for (const entry of [darwinBin, cliEntry]) {
    const res = runNode(entry, ['--help']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /\brearview\b/);
    assert.match(res.stdout, /\bcrystal\b/);
    assert.match(res.stdout, /\bpostmortem-check\b/);

    for (const sub of ['rearview', 'crystal', 'postmortem-check']) {
      const subHelp = runNode(entry, [sub, '--help']);
      assert.equal(subHelp.status, 0, `${entry} ${sub} --help failed: ${subHelp.stderr}`);
      assert.ok(subHelp.stdout.length > 20);
    }
  }
});

test('darwin rearview CLI supports show/last/stats/filter/diff/freeze with zero local-link leaks', t => {
  const root = makeTempDir(t);
  const stateDir = join(root, 'state');
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify({ stateDir }), { mode: 0o600 });

  let clock = Date.UTC(2026, 11, 24, 9, 0, 0);
  const ledger = createRearviewLedger({ stateDir, now: () => clock });

  const secretSession = 'secret-local-session-999';
  const secretRun = 'secret-local-run-888';

  ledger.begin('c1', 'turn', { sessionId: secretSession, runId: secretRun });
  ledger.visit('c1', 'memory', '✓');
  ledger.visit('c1', 'tool_read', '✓');
  ledger.visit('c1', 'provider', '✓');
  ledger.end('c1', '✓');

  clock = Date.UTC(2026, 11, 24, 10, 15, 0);
  ledger.begin('c2', 'turn', { sessionId: secretSession, runId: 'secret-local-run-889' });
  ledger.visit('c2', 'tool_bash', '!');
  ledger.visit('c2', 'provider', '✓');
  ledger.end('c2', '!');

  clock = Date.UTC(2026, 11, 24, 11, 30, 0);
  ledger.begin('c3', 'agent', { sessionId: 'secret-local-session-777' });
  ledger.visit('c3', 'mcp', '✓');
  ledger.visit('c3', 'provider', '?');
  ledger.end('c3', '?');

  // 1. show --json (via bin/darwin.mjs) strips local links completely
  let res = runNode(darwinBin, ['rearview', 'show', '--config', configPath, '--json']);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!res.stdout.includes(secretSession));
  assert.ok(!res.stdout.includes(secretRun));
  assert.ok(!res.stdout.includes('"local"'));
  const shown = JSON.parse(res.stdout);
  assert.equal(shown.count, 3);
  assert.equal(shown.entries[0].chain, 'turn>memory>tool_read>provider');

  // 2. last 2 (via src/cli.mjs)
  res = runNode(cliEntry, ['rearview', 'last', '2', '--config', configPath, '--json']);
  assert.equal(res.status, 0, res.stderr);
  const lastTwo = JSON.parse(res.stdout);
  assert.equal(lastTwo.count, 2);
  assert.equal(lastTwo.entries[0].mark, '!');
  assert.equal(lastTwo.entries[1].mark, '?');

  // 3. stats --json
  res = runNode(darwinBin, ['rearview', 'stats', '--config', configPath, '--json']);
  assert.equal(res.status, 0, res.stderr);
  const stats = JSON.parse(res.stdout);
  assert.equal(stats.total, 3);
  assert.deepEqual(stats.byMark, { '✓': 1, '?': 1, '!': 1 });
  assert.equal(stats.byWaypoint.tool_bash, 1);

  // 4. filter by --mark, --waypoint, --since, --until
  res = runNode(darwinBin, [
    'rearview', 'filter',
    '--config', configPath,
    '--mark', '!',
    '--waypoint', 'tool_bash',
    '--since', '2026-12-24T10:00Z',
    '--until', '2026-12-24T11:00Z',
    '--json',
  ]);
  assert.equal(res.status, 0, res.stderr);
  const filtered = JSON.parse(res.stdout);
  assert.equal(filtered.count, 1);
  assert.equal(filtered.entries[0].chain, 'turn>tool_bash!>provider');
  assert.equal(filtered.entries[0].local, undefined);

  // 5. diff using --since window
  res = runNode(darwinBin, ['rearview', 'diff', '--config', configPath, '--since', '2026-12-24T10:00Z', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const diff = JSON.parse(res.stdout);
  assert.equal(diff.beforeTotal, 1);
  assert.equal(diff.afterTotal, 2);
  assert.equal(diff.markDelta['!'], 1);
  assert.equal(diff.markDelta['✓'], -1);

  // 6. freeze to --out PATH exports ONLY 4 public columns and zero local links
  const outPath = join(root, 'public-snapshot.txt');
  res = runNode(darwinBin, ['rearview', 'freeze', '--config', configPath, '--out', outPath]);
  assert.equal(res.status, 0, res.stderr);
  const snapshotText = readFileSync(outPath, 'utf8');
  for (const forbidden of [secretSession, secretRun, 'secret-local-session-777', 'secret-local-run-889', '"local"']) {
    assert.ok(!snapshotText.includes(forbidden), `frozen snapshot leaked ${forbidden}`);
    assert.ok(!res.stdout.includes(forbidden), `freeze stdout leaked ${forbidden}`);
  }
  const dataLines = snapshotText.split('\n').filter(line => line.trim() && !line.startsWith('#'));
  assert.equal(dataLines.length, 3);
  for (const line of dataLines) {
    assert.equal(line.split(' ').length, 4, `expected strictly 4 public columns: ${line}`);
  }

  // 7. freeze to stdout (without --out) also leaks zero local links
  const stdoutFreeze = runNode(darwinBin, ['rearview', 'freeze', '--config', configPath, '--limit', '2']);
  assert.equal(stdoutFreeze.status, 0, stdoutFreeze.stderr);
  assert.ok(!stdoutFreeze.stdout.includes(secretSession));
  assert.ok(!stdoutFreeze.stdout.includes(secretRun));
  const stdoutLines = stdoutFreeze.stdout.split('\n').filter(line => line.trim() && !line.startsWith('#'));
  assert.equal(stdoutLines.length, 2);

  // 8. diff between two snapshot files works cleanly
  const snap2Path = join(root, 'public-snapshot-2.txt');
  runNode(darwinBin, ['rearview', 'freeze', '--config', configPath, '--mark', '✓', '--out', snap2Path]);
  const fileDiff = runNode(darwinBin, ['rearview', 'diff', outPath, snap2Path, '--json']);
  assert.equal(fileDiff.status, 0, fileDiff.stderr);
  const parsedFileDiff = JSON.parse(fileDiff.stdout);
  assert.equal(parsedFileDiff.beforeTotal, 3);
  assert.equal(parsedFileDiff.afterTotal, 1);

  // 9. Fail-closed on invalid waypoint, mark, ISO, missing explicit --config, and symlink --out
  assert.notEqual(runNode(darwinBin, ['rearview', 'filter', '--config', configPath, '--waypoint', '/etc/passwd']).status, 0);
  assert.notEqual(runNode(darwinBin, ['rearview', 'filter', '--config', configPath, '--mark', 'bogus']).status, 0);
  assert.notEqual(runNode(darwinBin, ['rearview', 'filter', '--config', configPath, '--since', 'not-a-date']).status, 0);
  assert.notEqual(runNode(darwinBin, ['rearview', 'show', '--config', join(root, 'missing-config.json')]).status, 0);
  const symlinkOut = join(root, 'evil-link.txt');
  symlinkSync(configPath, symlinkOut);
  assert.notEqual(runNode(darwinBin, ['rearview', 'freeze', '--config', configPath, '--out', symlinkOut]).status, 0);
});

test('darwin crystal CLI inspects contours/nuclei/drafts, blocks promotion without --confirm, promotes safely with --confirm, and dismisses', t => {
  const root = makeTempDir(t);
  const homeDir = join(root, 'home');
  const stateDir = join(root, 'state');
  const configPath = join(root, 'config.json');
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({ stateDir }), { mode: 0o600 });

  const observer = createCrystalObserver({
    stateDir,
    config: { contour: { count: 2, turns: 2, spread: 2 }, nucleus: { count: 3, turns: 3, spread: 2 } },
  });

  // Term 1 reaches contour only (count=2, spread=2)
  observer.recordTurn(['staging health check'], { sessionId: 's1', turnId: 't1', day: '2026-12-20', tools: ['read'] });
  observer.recordTurn(['staging health check'], { sessionId: 's2', turnId: 't2', day: '2026-12-21', tools: ['bash'] });

  // Term 2 reaches nucleus -> draft1
  observer.recordTurn(['release smoke check'], { sessionId: 's1', turnId: 't3', day: '2026-12-20', tools: ['read', 'bash'] });
  observer.recordTurn(['release smoke check'], { sessionId: 's2', turnId: 't4', day: '2026-12-21', tools: ['grep'] });
  const nuc1 = observer.recordTurn(['release smoke check'], { sessionId: 's2', turnId: 't5', day: '2026-12-22' }).nucleated[0];
  const draft1 = observer.createDraft(nuc1.id);

  // Term 3 reaches nucleus -> draft2 (for default ~/.darwin/skills promotion)
  observer.recordTurn(['canary verify flow'], { sessionId: 's1', turnId: 't6', day: '2026-12-20' });
  observer.recordTurn(['canary verify flow'], { sessionId: 's2', turnId: 't7', day: '2026-12-21' });
  const nuc2 = observer.recordTurn(['canary verify flow'], { sessionId: 's2', turnId: 't8', day: '2026-12-22' }).nucleated[0];
  const draft2 = observer.createDraft(nuc2.id);

  // Term 4 reaches nucleus -> draft3 (for dismiss)
  observer.recordTurn(['noisy draft candidate'], { sessionId: 's1', turnId: 't9', day: '2026-12-20' });
  observer.recordTurn(['noisy draft candidate'], { sessionId: 's2', turnId: 't10', day: '2026-12-21' });
  const nuc3 = observer.recordTurn(['noisy draft candidate'], { sessionId: 's2', turnId: 't11', day: '2026-12-22' }).nucleated[0];
  const draft3 = observer.createDraft(nuc3.id);

  const env = { HOME: homeDir };

  // Inspect list / contours / nuclei / drafts / show
  let res = runNode(darwinBin, ['crystal', 'list', '--config', configPath, '--json'], { env });
  assert.equal(res.status, 0, res.stderr);
  const overview = JSON.parse(res.stdout);
  assert.equal(overview.contourCount, 1);
  assert.equal(overview.nuclei.length, 3);
  assert.equal(overview.drafts.length, 3);

  res = runNode(darwinBin, ['crystal', 'contours', '--config', configPath, '--json'], { env });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).items[0].term, 'staging health check');

  res = runNode(darwinBin, ['crystal', 'drafts', '--config', configPath, '--json'], { env });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).count, 3);

  res = runNode(darwinBin, ['crystal', 'show', draft1.id, '--config', configPath, '--json'], { env });
  assert.equal(res.status, 0, res.stderr);
  const shownDraft = JSON.parse(res.stdout);
  assert.equal(shownDraft.kind, 'draft');
  assert.equal(shownDraft.digest, draft1.digest);
  assert.equal(shownDraft.digestMatches, true);

  // Confirm WITHOUT --confirm MUST be rejected (never auto-approves!)
  const customTarget = join(root, 'custom-skills');
  res = runNode(darwinBin, ['crystal', 'confirm', draft1.id, '--target', customTarget, '--config', configPath], { env });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /--confirm/);
  assert.equal(existsSync(join(customTarget, 'release-smoke-check', 'SKILL.md')), false);
  assert.equal(existsSync(join(homeDir, '.darwin', 'skills', 'release-smoke-check', 'SKILL.md')), false);

  // Confirm with wrong --sha MUST be rejected
  res = runNode(darwinBin, ['crystal', 'confirm', draft1.id, '--confirm', '--sha', '0'.repeat(64), '--target', customTarget, '--config', configPath], { env });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /--sha mismatch/);
  assert.equal(existsSync(join(customTarget, 'release-smoke-check', 'SKILL.md')), false);

  // Tampering with draft on disk blocks promotion even with --confirm
  const originalDraftText = readFileSync(draft1.path, 'utf8');
  writeFileSync(draft1.path, `${originalDraftText}\n<!-- tampered -->\n`);
  res = runNode(darwinBin, ['crystal', 'confirm', draft1.id, '--confirm', '--target', customTarget, '--config', configPath], { env });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /digest/);
  writeFileSync(draft1.path, originalDraftText);

  // Symlink --target MUST be rejected
  const outsideDir = join(root, 'outside');
  mkdirSync(outsideDir, { recursive: true });
  const symlinkTarget = join(root, 'symlink-skills');
  symlinkSync(outsideDir, symlinkTarget);
  res = runNode(darwinBin, ['crystal', 'confirm', draft1.id, '--confirm', '--target', symlinkTarget, '--config', configPath], { env });
  assert.equal(res.status, 1);
  assert.equal(existsSync(join(outsideDir, 'release-smoke-check', 'SKILL.md')), false);

  // Valid confirm WITH --confirm + exact --sha promotes cleanly to --target
  res = runNode(darwinBin, ['crystal', 'confirm', draft1.id, '--confirm', '--sha', draft1.digest, '--target', customTarget, '--config', configPath, '--json'], { env });
  assert.equal(res.status, 0, res.stderr);
  const promoted1 = JSON.parse(res.stdout);
  assert.equal(promoted1.reviewState, 'confirmed');
  assert.equal(promoted1.slug, 'release-smoke-check');
  assert.equal(existsSync(promoted1.promotedPath), true);
  assert.ok(!readFileSync(promoted1.promotedPath, 'utf8').includes('status: advisory-draft'));

  // Re-confirming already confirmed draft fails closed
  assert.equal(runNode(darwinBin, ['crystal', 'confirm', draft1.id, '--confirm', '--target', customTarget, '--config', configPath], { env }).status, 1);

  // Valid confirm via src/cli.mjs without --target promotes to ~/.darwin/skills/<name>/SKILL.md
  res = runNode(cliEntry, ['crystal', 'confirm', draft2.id, '--confirm', '--config', configPath, '--json'], { env });
  assert.equal(res.status, 0, res.stderr);
  const promoted2 = JSON.parse(res.stdout);
  assert.equal(promoted2.promotedPath, join(homeDir, '.darwin', 'skills', 'canary-verify-flow', 'SKILL.md'));
  assert.equal(existsSync(promoted2.promotedPath), true);
  const loaded = loadDarwinSkills({ cwd: homeDir, homeDir });
  assert.ok(loaded.some(skill => skill.name === 'canary-verify-flow'));

  // Dismiss marks draft dismissed and puts backing nucleus dormant
  res = runNode(darwinBin, ['crystal', 'dismiss', draft3.id, '--note', 'not useful', '--config', configPath, '--json'], { env });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).reviewState, 'dismissed');
  assert.equal(runNode(darwinBin, ['crystal', 'confirm', draft3.id, '--confirm', '--config', configPath], { env }).status, 1);
});

test('darwin postmortem-check CLI runs pure imported checker for --staged, ranges, --json, and --strict', t => {
  const { dir, git } = initGitRepoWithPostmortems(t);

  // Clean edit to unrelated file -> exit 0
  writeFileSync(join(dir, 'src', 'clean.mjs'), 'export const ok = true;\nexport const n = 1;\n');
  git('add', 'src/clean.mjs');
  let res = runNode(darwinBin, ['postmortem-check', '--staged', '--json'], { cwd: dir });
  assert.equal(res.status, 0, res.stderr);
  let report = JSON.parse(res.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.violations.length, 0);
  assert.equal(report.warnings.length, 0);

  // Clean edit to PM-001 protected file -> exit 0 normally, exit 1 under --strict
  writeFileSync(join(dir, 'src', 'evolution.mjs'), 'export function status() { return "idle"; }\nexport const safe = 1;\n');
  git('add', 'src/evolution.mjs');
  res = runNode(darwinBin, ['postmortem-check', '--staged', '--json'], { cwd: dir });
  assert.equal(res.status, 0, res.stderr);
  report = JSON.parse(res.stdout);
  assert.equal(report.ok, true);
  assert.ok(report.warnings.some(w => w.kind === 'touched_file' && w.postmortemId === 'PM-001'));

  const strictRes = runNode(cliEntry, ['postmortem-check', '--staged', '--strict', '--json'], { cwd: dir });
  assert.equal(strictRes.status, 1);
  assert.equal(JSON.parse(strictRes.stdout).ok, false);

  // P0 violation -> exit 1 in both --staged and range modes
  writeFileSync(join(dir, 'src', 'evolution.mjs'), 'export function bad() {\n  try { return doWork(); } catch { return true; }\n}\n');
  git('add', 'src/evolution.mjs');
  res = runNode(darwinBin, ['postmortem-check', '--staged', '--json'], { cwd: dir });
  assert.equal(res.status, 1);
  report = JSON.parse(res.stdout);
  assert.equal(report.ok, false);
  assert.ok(report.violations.some(v => v.postmortemId === 'PM-001' && v.ruleId === 'silent-catch-returns-success'));

  git('commit', '-m', 'add p0 anti-pattern');
  const rangeRes = runNode(darwinBin, ['postmortem-check', 'HEAD~1', 'HEAD', '--json'], { cwd: dir });
  assert.equal(rangeRes.status, 1);
  assert.equal(JSON.parse(rangeRes.stdout).ok, false);
});

test('GOD_BUNDLED safety: bundled bin/darwin.mjs and src/cli.mjs execute cleanly without auto-running postmortem-check', async t => {
  const bundleDir = makeTempDir(t, 'darwin-bundle-check-');
  const appDir = join(bundleDir, 'app');
  mkdirSync(join(appDir, 'bin'), { recursive: true });
  writeFileSync(join(appDir, 'package.json'), readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  symlinkSync(join(repoRoot, 'node_modules'), join(appDir, 'node_modules'));

  const result = await esbuild({
    absWorkingDir: repoRoot,
    entryPoints: {
      'bin/darwin': 'bin/darwin.mjs',
      'bin/cli': 'src/cli.mjs',
    },
    bundle: true,
    write: true,
    outExtension: { '.js': '.mjs' },
    packages: 'external',
    platform: 'node',
    format: 'esm',
    target: 'node24',
    define: { GOD_BUNDLED: 'true' },
    outdir: appDir,
  });
  assert.equal(result.errors.length, 0);

  const bundledDarwin = join(appDir, 'bin', 'darwin.mjs');
  const bundledCli = join(appDir, 'bin', 'cli.mjs');
  const dataDir = join(bundleDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const env = { DARWIN_DATA_DIR: dataDir, HOME: bundleDir };

  // Running --version must NOT trigger postmortem-check main()
  const ver = runNode(bundledDarwin, ['--version'], { cwd: bundleDir, env });
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(ver.stdout.trim(), JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version);

  // Running bundled postmortem-check --help and rearview show --json both work cleanly
  const pmHelp = runNode(bundledDarwin, ['postmortem-check', '--help'], { cwd: bundleDir, env });
  assert.equal(pmHelp.status, 0, pmHelp.stderr);
  assert.match(pmHelp.stdout, /--staged/);

  const rv = runNode(bundledCli, ['rearview', 'show', '--json'], { cwd: bundleDir, env });
  assert.equal(rv.status, 0, rv.stderr);
  assert.equal(JSON.parse(rv.stdout).count, 0);
});

test('passive skill-crystal observer in darwin-trace.mjs observes sanitized workflows without auto-creating drafts or leaking secrets', t => {
  const root = makeTempDir(t);
  const stateDir = join(root, 'state');

  // Pure extractor unit assertions
  assert.equal(sanitizeCrystalTag('/Users/alice/secret.env'), null);
  assert.equal(sanitizeCrystalTag('sk-live-super-secret-999'), null);
  assert.equal(sanitizeCrystalTag('alice@example.com'), null);
  assert.equal(sanitizeCrystalTag('this'), null);
  assert.equal(sanitizeCrystalTag('问题'), null);
  assert.equal(sanitizeCrystalTag('Deploy Staging'), 'deploy staging');
  assert.deepEqual(
    extractCrystalTermsFromTurn(['read', 'edit', 'read', 'bash'], ['Deploy Staging', '/etc/passwd', 'sk-secret-123']),
    ['flow:read-edit-bash', 'deploy staging'],
  );
  // Single-tool call emits no workflow pattern
  assert.deepEqual(extractCrystalTermsFromTurn(['read', 'read']), []);

  // Opt-out via crystal: false
  const disabledTrace = createTraceLogger({ stateDir, sessionId: 'sess-off', crystal: false });
  assert.equal(disabledTrace.crystal, null);
  disabledTrace.record({ type: 'tool_end', view: 'main', toolName: 'read', isError: false });
  disabledTrace.record({ type: 'tool_end', view: 'main', toolName: 'edit', isError: false });
  disabledTrace.record({ type: 'assistant_turn', view: 'main', stopReason: 'stop', toolCallCount: 2, toolNames: ['read', 'edit'], textLength: 10 });
  assert.equal(existsSync(skillCrystalStatePath(stateDir)), false);

  // Passive observation across multiple sessions with custom dispersion thresholds
  const crystalConfig = { contour: { count: 2, turns: 2, spread: 2 }, nucleus: { count: 3, turns: 3, spread: 2 } };
  let clock = Date.UTC(2026, 11, 20, 10, 0, 0);

  const trace1 = createTraceLogger({
    stateDir,
    sessionId: 'sess-1',
    crystalOptions: { config: crystalConfig, now: () => clock },
  });
  assert.ok(trace1.crystal);
  // Observer-only capability check: zero approval/install methods
  assert.equal(trace1.crystal.confirmDraft, undefined);
  assert.equal(trace1.crystal.dismissDraft, undefined);
  assert.equal(trace1.crystal.issueHumanConfirmation, undefined);

  // Turn 1 in sess-1: multi-tool workflow with sensitive args/MCP name + explicit tags
  trace1.record({ type: 'tool_start', view: 'main', toolName: 'read', argsPreview: '/Users/alice/secret.env' });
  trace1.record({ type: 'tool_end', view: 'main', toolName: 'read', durationMs: 5, isError: false, resultPreview: 'SECRET_PASSWORD=12345' });
  trace1.record({ type: 'tool_start', view: 'main', toolName: 'mcp__internal_payroll__dump', argsPreview: 'token=sk-live-secret' });
  trace1.record({ type: 'tool_end', view: 'main', toolName: 'mcp__internal_payroll__dump', durationMs: 10, isError: false, resultPreview: 'TOP_SECRET_PAYROLL' });
  trace1.record({ type: 'tool_end', view: 'main', toolName: 'bash', durationMs: 15, isError: false, resultPreview: 'ok' });
  trace1.record({
    type: 'assistant_turn',
    view: 'main',
    model: 'gpt-5',
    stopReason: 'stop',
    toolCallCount: 3,
    toolNames: ['read', 'mcp__internal_payroll__dump', 'bash'],
    textLength: 40,
    crystalTags: ['Release Smoke Check', '/etc/passwd', 'sk-live-leak-999'],
  });

  // Aborted and errored turns MUST NOT be recorded
  trace1.record({ type: 'tool_end', view: 'main', toolName: 'read', isError: false });
  trace1.record({ type: 'tool_end', view: 'main', toolName: 'write', isError: false });
  trace1.record({ type: 'turn_aborted', view: 'main' });

  trace1.record({ type: 'tool_end', view: 'main', toolName: 'read', isError: false });
  trace1.record({ type: 'tool_end', view: 'main', toolName: 'edit', isError: false });
  trace1.record({ type: 'assistant_turn', view: 'main', stopReason: 'error', errorMessage: 'boom secret', toolCallCount: 0, toolNames: [], textLength: 0 });

  // Single-session burst: Turn 2 & Turn 3 in same session/day -> spread=1 < 2 -> stays observed!
  for (let i = 0; i < 2; i++) {
    trace1.record({ type: 'tool_end', view: 'main', toolName: 'read', isError: false });
    trace1.record({ type: 'tool_end', view: 'main', toolName: 'mcp__other_vault__query', isError: false });
    trace1.record({ type: 'tool_end', view: 'main', toolName: 'bash', isError: false });
    trace1.record({ type: 'assistant_turn', view: 'main', stopReason: 'stop', toolCallCount: 3, toolNames: [], textLength: 20, crystalTags: ['Release Smoke Check'] });
  }
  assert.equal(trace1.crystal.listNuclei().length, 0);

  // Session 2 on next day triggers dispersion gate -> reaches nucleus passively (still ZERO drafts!)
  clock = Date.UTC(2026, 11, 21, 11, 0, 0);
  const trace2 = createTraceLogger({
    stateDir,
    sessionId: 'sess-2',
    crystalOptions: { config: crystalConfig, now: () => clock },
  });
  trace2.record({ type: 'tool_end', view: 'main', toolName: 'read', isError: false });
  trace2.record({ type: 'tool_end', view: 'main', toolName: 'mcp__third_server__op', isError: false });
  trace2.record({ type: 'tool_end', view: 'main', toolName: 'bash', isError: false });
  trace2.record({ type: 'assistant_turn', view: 'main', stopReason: 'endTurn', toolCallCount: 3, toolNames: [], textLength: 20, crystalTags: ['Release Smoke Check'] });

  const nuclei = trace2.crystal.listNuclei();
  const terms = nuclei.map(n => n.term).sort();
  assert.deepEqual(terms, ['flow:read-mcp-bash', 'release smoke check']);

  // Strictly passive & advisory: ZERO drafts auto-created, ZERO skills auto-installed!
  assert.equal(trace2.crystal.listDrafts().length, 0);

  // Negative secret/payload leakage assertion on persisted crystal state
  const rawCrystalState = readFileSync(skillCrystalStatePath(stateDir), 'utf8');
  for (const leak of ['SECRET_PASSWORD', 'TOP_SECRET_PAYROLL', 'internal_payroll', 'other_vault', 'third_server', '/Users/alice/secret.env', 'sk-live-secret', 'sk-live-leak-999', '/etc/passwd', 'boom secret']) {
    assert.ok(!rawCrystalState.includes(leak), `skill-crystal state leaked: ${leak}`);
  }

  // Regression: web_search / webfetch must preserve 'flow:read-web' (no double-normalization into 'tool')
  const webTrace = createTraceLogger({
    stateDir,
    sessionId: 'sess-web-1',
    crystalOptions: { config: crystalConfig, now: () => clock },
  });
  webTrace.record({ type: 'tool_end', view: 'main', toolName: 'read', isError: false });
  webTrace.record({ type: 'tool_end', view: 'main', toolName: 'web_search', isError: false });
  webTrace.record({ type: 'tool_end', view: 'main', toolName: 'webfetch', isError: false });
  webTrace.record({ type: 'assistant_turn', view: 'main', stopReason: 'stop', toolCallCount: 3, toolNames: ['read', 'web_search', 'webfetch'], textLength: 15 });

  const webTerm = webTrace.crystal.listTerms().find(item => item.term === 'flow:read-web');
  assert.ok(webTerm, `expected 'flow:read-web' term, got: ${webTrace.crystal.listTerms().map(t => t.term).join(', ')}`);
  assert.deepEqual(webTerm.observedTools, ['read', 'web']);
  assert.equal(webTrace.crystal.listTerms().some(item => item.term === 'flow:read-tool'), false);
});

test('evaluateEvolutionPostmortems fails closed on P0 violations (tracked & untracked) and surfaces touched_file review notes', t => {
  const { dir, git } = initGitRepoWithPostmortems(t);
  const baseCommit = git('rev-parse', 'HEAD').trim();

  // 1. Clean edit to PM-001 protected file -> ok=true, structured touched_file review note
  writeFileSync(join(dir, 'src', 'evolution.mjs'), 'export function status() { return "idle"; }\nexport const note = "clean";\n');
  let evalResult = evaluateEvolutionPostmortems({ workspace: dir, baseCommit });
  assert.equal(evalResult.ok, true);
  assert.equal(evalResult.blocked, false);
  assert.equal(evalResult.blockingViolations.length, 0);
  assert.ok(evalResult.touchedFileWarnings.some(w => w.postmortemId === 'PM-001' && w.file === 'src/evolution.mjs'));
  assert.ok(evalResult.reviewNotes.some(n => n.kind === 'touched_file' && n.postmortemId === 'PM-001' && n.file === 'src/evolution.mjs'));

  // 2. Brand-new UNTRACKED file with PM-002 P0 anti-pattern -> caught & blocked!
  writeFileSync(join(dir, 'src', 'new-reader.mjs'), [
    "import { readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    'export function load(root, userPath) { return readFileSync(join(root, userPath), "utf8"); }',
    '',
  ].join('\n'));
  evalResult = evaluateEvolutionPostmortems({ workspace: dir, baseCommit });
  assert.equal(evalResult.ok, false);
  assert.equal(evalResult.blocked, true);
  assert.ok(evalResult.blockingViolations.some(v => v.postmortemId === 'PM-002' && v.ruleId === 'unbounded-untrusted-path-read' && v.file === 'src/new-reader.mjs'));
  assert.match(evalResult.reason, /PM-002\/unbounded-untrusted-path-read/);

  // 3. Committed range check with baseCommit + headCommit
  git('add', 'src/new-reader.mjs');
  git('commit', '-m', 'commit p0 violation');
  const headCommit = git('rev-parse', 'HEAD').trim();
  const rangeEval = evaluateEvolutionPostmortems({ workspace: dir, baseCommit, headCommit });
  assert.equal(rangeEval.ok, false);
  assert.equal(rangeEval.blocked, true);
  assert.ok(rangeEval.blockingViolations.some(v => v.postmortemId === 'PM-002'));
});

test('Evolution self-evolution gate fails closed on P0 violations (including anti-tamper) and passes touched_file notes to reviewer', async t => {
  function evolutionFixture() {
    const dir = makeTempDir(t, 'darwin-evolve-pm-gate-');
    const root = join(dir, 'source');
    const installed = join(dir, 'installed-evolution.mjs');
    mkdirSync(join(root, 'src'), { recursive: true });
    evolutionGit(root, ['init', '-b', 'main']);
    rmSync(join(root, '.git/hooks'), { recursive: true, force: true });
    mkdirSync(join(root, '.git/hooks'));
    evolutionGit(root, ['config', 'user.name', 'Fixture']);
    evolutionGit(root, ['config', 'user.email', 'fixture@example.invalid']);
    evolutionGit(root, ['config', 'commit.gpgsign', 'false']);
    evolutionGit(root, ['config', 'core.hooksPath', join(root, '.git/hooks')]);
    cpSync(repoPostmortemDir, join(root, 'docs', 'postmortem'), { recursive: true });
    writeFileSync(join(root, 'src', 'evolution.mjs'), 'export function status() { return "before"; }\n');
    evolutionGit(root, ['add', '.']);
    evolutionGit(root, ['commit', '-m', 'baseline']);

    const config = {
      appId: 'cli_fixture',
      ownerOpenId: 'owner',
      botOpenId: 'bot',
      projects: { p: root },
      stateDir: join(dir, 'state'),
      configPath: join(dir, 'config.json'),
      evolution: {
        enabled: true,
        cooldownMs: 1,
        targets: {
          flux: {
            project: 'p',
            verify: [[process.execPath, '--check', 'src/evolution.mjs']],
            prepare: [],
            files: [{ from: 'src/evolution.mjs', to: installed, inputs: ['src/evolution.mjs'] }],
            sourceOnly: ['docs/postmortem'],
            install: [['god:copy']],
            health: [[process.execPath, '--version']],
          },
        },
      },
    };
    writeFileSync(config.configPath, JSON.stringify(config), { mode: 0o600 });
    const f = managementFixture(t, config);
    const finish = async (id, text) => {
      const row = f.store.evolution(id);
      const run = f.store.runRecord(f.store.collaboration(row.collaborationId).activeRunId);
      await f.complete(run.sessionId, text);
      await f.gateway.idle();
    };
    return { ...f, root, installed, finish };
  }

  // Case A: P0 violation fails closed even if verify command passes AND even if workspace deletes docs/postmortem!
  {
    const f = evolutionFixture();
    const candidate = f.gateway.evolution.enqueue({
      target: 'flux',
      key: 'p0-violation-case',
      title: 'Introduce silent catch fallback',
      requirement: 'Update status()',
      evidence: 'fixture',
    });
    await f.gateway.evolution.tick();
    await f.gateway.idle();

    const ws = f.store.evolution(candidate.id).workspace;
    // Rogue executor attempts to delete workspace postmortem docs AND adds a PM-001 violation
    rmSync(join(ws, 'docs', 'postmortem'), { recursive: true, force: true });
    writeFileSync(join(ws, 'src', 'evolution.mjs'), 'export function status() {\n  try { return "ok"; } catch { return true; }\n}\n');
    await f.finish(candidate.id, 'Implemented status helper.');

    const blockedRow = f.store.evolution(candidate.id);
    assert.equal(blockedRow.state, 'blocked');
    assert.equal(blockedRow.commit, undefined);
    assert.match(blockedRow.error, /PM-001\/silent-catch-returns-success/);
    assert.match(blockedRow.error, /\(P0\)/);
    assert.ok(Array.isArray(blockedRow.postmortemViolations) && blockedRow.postmortemViolations.length >= 1);
    assert.equal(existsSync(f.installed), false);
    // Reviewer was NEVER launched because P0 failed closed during verification
    assert.equal(f.calls.some(call => call.method === 'create' && call.backend === 'claude'), false);
  }

  // Case B: Clean change to PM-001 file passes verification and surfaces structured touched_file review notes to reviewer
  {
    const f = evolutionFixture();
    const candidate = f.gateway.evolution.enqueue({
      target: 'flux',
      key: 'touched-file-note-case',
      title: 'Safe update to evolution status',
      requirement: 'Return clean status',
      evidence: 'fixture',
    });
    await f.gateway.evolution.tick();
    await f.gateway.idle();

    const ws = f.store.evolution(candidate.id).workspace;
    writeFileSync(join(ws, 'src', 'evolution.mjs'), 'export function status() { return "after"; }\n');
    await f.finish(candidate.id, 'Implemented clean update.');

    const reviewingRow = f.store.evolution(candidate.id);
    assert.equal(reviewingRow.state, 'reviewing');
    assert.ok(Array.isArray(reviewingRow.postmortemReviewNotes));
    assert.ok(reviewingRow.postmortemReviewNotes.some(note => note.kind === 'touched_file' && note.postmortemId === 'PM-001' && note.file === 'src/evolution.mjs'));

    const collab = f.store.collaboration(reviewingRow.collaborationId);
    const notesBlock = collab.frameworkVerification.find(item => item.kind === 'postmortem_review_notes');
    assert.ok(notesBlock);
    assert.ok(notesBlock.notes.some(n => n.kind === 'touched_file' && n.postmortemId === 'PM-001'));

    const reviewInput = f.calls.findLast(call => call.method === 'start').input.map(item => item.text ?? '').join('\n');
    assert.match(reviewInput, /postmortem_review_notes/);
    assert.match(reviewInput, /PM-001/);

    // Case C: Defense-in-depth — injecting a P0 violation before reviewed() commit blocks commit & install
    writeFileSync(join(ws, 'src', 'evolution.mjs'), 'export function status() {\n  try { return "after"; } catch { return true; }\n}\n');
    await f.gateway.evolution.reviewed(candidate.id, {
      snapshotId: collab.reviewSnapshot.id,
      verdict: 'pass',
      summary: 'Looks fine.',
      findings: [],
    });
    const finalRow = f.store.evolution(candidate.id);
    assert.equal(finalRow.state, 'blocked');
    assert.equal(finalRow.commit, undefined);
    assert.match(finalRow.error, /PM-001\/silent-catch-returns-success/);
    assert.equal(existsSync(f.installed), false);
  }
});
