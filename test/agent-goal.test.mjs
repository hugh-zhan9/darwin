import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../bin/darwin.mjs', import.meta.url));

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'darwin-agent-goal-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const stateDir = join(root, 'state');
  for (const dir of [repo, stateDir]) mkdirSync(dir);
  const git = (...args) => execFileSync('/usr/bin/git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial', '--allow-empty');
  const expected = git('rev-parse', 'HEAD');
  const config = join(root, 'config.json');
  writeFileSync(config, JSON.stringify({ appId: 'cli_fixture', ownerOpenId: 'ou_test', botOpenId: 'ou_bot', stateDir, projects: { demo: repo } }));
  const invoke = (args, { env, imports = [] } = {}) => spawnSync(process.execPath, [...imports, entry, 'agent', ...args, '--config', config], { encoding: 'utf8', timeout: 15000, env });
  const cli = (...args) => invoke(args);
  return { cli, invoke, expected, repo, root, stateDir, config, git };
}

test('Darwin verifies the agreed exact local HEAD and reads the same receipt after restart', t => {
  const f = fixture(t);
  const checked = f.cli('verify-head', '--project', 'demo', '--commit', f.expected);
  assert.equal(checked.status, 0, checked.stderr);
  const report = JSON.parse(checked.stdout);
  assert.equal(report.state, 'verified');
  assert.equal(report.goal.commit, f.expected);
  assert.deepEqual(report.evidence.map(item => item.kind), ['head-observed', 'commit-verified']);
  const later = f.cli('status', report.id);
  assert.equal(later.status, 0, later.stderr);
  assert.deepEqual(JSON.parse(later.stdout), report);
});

test('different HEAD produces useful local evidence for present and absent target commits, but never changes HEAD', t => {
  const f = fixture(t);
  f.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'second', '--allow-empty');
  const actual = f.git('rev-parse', 'HEAD');
  for (const [target, outcome] of [[f.expected, 'commit'], ['f'.repeat(40), 'missing']]) {
    const result = f.cli('verify-head', '--project', 'demo', '--commit', target);
    assert.equal(result.status, 2, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.state, 'blocked');
    assert.equal(report.evidence[0].head, actual);
    assert.equal(report.evidence[1].action, 'diagnose-mismatch');
    assert.equal(report.evidence[1].object, outcome);
    assert.equal(f.git('rev-parse', 'HEAD'), actual);
  }
});

test('absent Git evidence is unconfirmed and does not accidentally inspect the parent repository', t => {
  const f = fixture(t);
  const nested = join(f.repo, 'nested');
  mkdirSync(nested);
  const config = JSON.parse(readFileSync(f.config, 'utf8'));
  config.projects.demo = nested;
  writeFileSync(f.config, JSON.stringify(config));
  const result = f.cli('verify-head', '--project', 'demo', '--commit', f.expected);
  assert.equal(result.status, 2, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.state, 'unconfirmed');
  assert.deepEqual(report.evidence, []);
});

test('after interruption, status reports the last observed evidence without replaying the pending action', t => {
  const f = fixture(t);
  const hook = `import cp from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    const original = cp.spawnSync;
    cp.spawnSync = (file, args, options) => {
      if (args.includes('cat-file')) process.exit(67);
      return original(file,args,options);
    };
    syncBuiltinESMExports();`;
  const imports = ['--import', 'data:text/javascript,' + encodeURIComponent(hook)];
  const checking = f.invoke(['verify-head', '--project', 'demo', '--commit', f.expected], { imports });
  assert.equal(checking.status, 67, checking.stderr);
  const directory = join(f.stateDir, 'agent-goals-v1');
  const [id] = readdirSync(directory);
  assert.match(checking.stderr, new RegExp(id));
  const receiptPath = join(directory, id, 'receipt.json');
  const rawReceipt = readFileSync(receiptPath, 'utf8');
  assert.equal(JSON.parse(rawReceipt).state, 'pending');
  const replay = f.invoke(['status', id], { imports });
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).state, 'unconfirmed');
  assert.equal(JSON.parse(replay.stdout).nextAction, 'confirm-checkout');
  assert.deepEqual(JSON.parse(replay.stdout).evidence.map(event => event.kind), ['head-observed']);
  assert.equal(readFileSync(receiptPath, 'utf8'), rawReceipt);
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(statSync(receiptPath).mode & 0o777, 0o600);
});

test('strict goal schema rejects unknown projects and Git selectors; local Git ignores process redirection', t => {
  const f = fixture(t);
  for (const args of [
    ['verify-head', '--project', 'missing', '--commit', f.expected],
    ['verify-head', '--project', 'demo', '--commit', 'HEAD^{commit}'],
    ['verify-head', '--project', 'demo', '--commit', f.expected, '--fetch', 'yes'],
    ['status', '../config.json'],
  ]) {
    assert.equal(f.cli(...args).status, 1);
    assert.equal(existsSync(join(f.stateDir, 'agent-goals-v1')), false);
  }
  const fake = join(f.root, 'git');
  const touched = join(f.root, 'fake-git-invoked');
  writeFileSync(fake, `#!/bin/sh\ntouch "${touched}"\nexit 12\n`, { mode: 0o700 });
  const verified = f.invoke(['verify-head', '--project', 'demo', '--commit', f.expected], {
    env: { ...process.env, PATH: f.root, GIT_DIR: join(f.root, 'wrong-git-dir'), GIT_WORK_TREE: f.root },
  });
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(existsSync(touched), false);
});

test('a moving HEAD is unconfirmed even when the expected object is present', t => {
  const f = fixture(t);
  const hook = `import cp from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    const original = cp.spawnSync;
    cp.spawnSync = (file, args, options) => {
      const result = original(file,args,options);
      if (args.includes('cat-file')) {
        const changed = original('/usr/bin/git', [
          '-C', ${JSON.stringify(f.repo)}, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
          'commit', '-qm', 'changed during observation', '--allow-empty'
        ]);
        if (changed.status !== 0) process.exit(68);
      }
      return result;
    };
    syncBuiltinESMExports();`;
  const result = f.invoke(['verify-head', '--project', 'demo', '--commit', f.expected], {
    imports: ['--import', 'data:text/javascript,' + encodeURIComponent(hook)],
  });
  assert.equal(result.status, 2, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.state, 'unconfirmed');
  assert.equal(report.evidence[0].head, f.expected);
  assert.equal(report.evidence[1].object, 'commit');
  assert.equal(report.evidence[1].head, f.git('rev-parse', 'HEAD'));
  assert.notEqual(report.evidence[1].head, f.expected);
});
