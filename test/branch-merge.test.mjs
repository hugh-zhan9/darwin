import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ExecutionOwnership } from '../packages/god-core/ownership.mjs';
import { createBugWatchWorkspace, git, removeBugWatchWorkspace, workbenchCwdAllowed } from '../packages/god-core/workspaces.mjs';
import { BranchMerge, isProtectedBranch, validateBranchName } from '../packages/god-integrations/branch-merge.mjs';
import { Store } from '../src/store.mjs';

const targetBranch = 'dev-trs-zyk';
const targetRef = `refs/heads/${targetBranch}`;

function commit(cwd, file, message) {
  writeFileSync(join(cwd, file), `${message}\n`);
  git(cwd, ['add', '--', file]);
  git(cwd, ['-c', 'commit.gpgsign=false', 'commit', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

function setup(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'darwin-branch-merge-')));
  const repoRoot = join(dir, 'repo'), remote = join(dir, 'remote.git');
  const config = { stateDir: join(dir, 'state') }, runId = randomUUID();
  const parent = join(config.stateDir, 'workbench-worktrees');
  const store = new Store(config.stateDir);
  t.after(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ownership = new ExecutionOwnership(store), merger = new BranchMerge({ config, ownership });
  git(dir, ['init', '--initial-branch=local', repoRoot]);
  git(dir, ['init', '--bare', `--initial-branch=${targetBranch}`, remote]);
  git(repoRoot, ['config', 'user.name', 'Fixture']);
  git(repoRoot, ['config', 'user.email', 'fixture@example.invalid']);
  const base = commit(repoRoot, 'shared.txt', 'base');
  git(repoRoot, ['remote', 'add', 'origin', remote]);
  git(repoRoot, ['push', 'origin', `HEAD:${targetRef}`]);
  const workspace = createBugWatchWorkspace(config, runId, 0, repoRoot, 'bugwatch/fix');
  const input = { runId, repoRoot, targetBranch };
  const resourceKey = `git-ref:local:${remote}:${targetRef}`;
  return { dir, repoRoot, remote, config, parent, ownership, merger, base, workspace, input, resourceKey };
}

function assertMergeWorktreesClean({ repoRoot, config, parent, workspace, input }) {
  assert.deepEqual(readdirSync(parent), [`bugwatch-${input.runId}-0`]);
  assert.equal(git(repoRoot, ['worktree', 'list', '--porcelain']).includes('bugwatch-merge-'), false);
  for (const attempt of [0, 1]) {
    assert.equal(workbenchCwdAllowed(config, join(parent, `bugwatch-merge-${input.runId}-0-${attempt}`)), false);
  }
  assert.equal(workbenchCwdAllowed(config, workspace.path), true);
}

// Move the local bare ref just before the chosen Git command, then run real Git.
function moveBefore(t, { dir, remote, base }, command, commits) {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const moves = Object.fromEntries(commits.map((sha, i) => [(i ? commits[i - 1] : base), sha]));
  writeFileSync(join(bin, 'git'), `#!/usr/bin/env node
const { execFileSync, spawnSync } = require('node:child_process');
const git = ${JSON.stringify(realGit)};
const remote = ${JSON.stringify(remote)};
const ref = ${JSON.stringify(targetRef)};
const moves = ${JSON.stringify(moves)};
const args = process.argv.slice(2);
if (args[args.indexOf('-C') + 2] === ${JSON.stringify(command)}) {
  const current = execFileSync(git, ['-C', remote, 'rev-parse', ref], { encoding: 'utf8' }).trim();
  if (moves[current]) execFileSync(git, ['-C', remote, 'update-ref', ref, moves[current], current]);
}
process.exit(spawnSync(git, args, { stdio: 'inherit' }).status ?? 1);
`, { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => { process.env.PATH = path; });
}

test('validates branch names and recognizes protected branches despite case or full ref', () => {
  assert.equal(validateBranchName(' release/dev-trs-zyk '), 'release/dev-trs-zyk');
  for (const bad of ['', 'a'.repeat(121), 'a..b', 'a@{b', 'a\\b', '/a', '-a', '.a', 'a/', 'a.lock', 42]) {
    assert.throws(() => validateBranchName(bad), { code: 'invalid_branch' });
  }
  for (const branch of ['main', 'refs/heads/MASTER', 'Prod', 'production', 'live']) assert.equal(isProtectedBranch(branch), true);
  assert.equal(isProtectedBranch(targetBranch), false);
});

test('fetches base, rejects dirty fixes, merges with no-ff, and verifies landing', async t => {
  const f = setup(t), { merger, workspace, repoRoot, remote, input, base, ownership, resourceKey, dir } = f;
  assert.deepEqual(await merger.fetchBase(repoRoot, { baseBranch: ` ${targetBranch} ` }),
    { remote: 'origin', remoteUrl: remote, baseBranch: targetBranch, baseCommit: base });
  git(workspace.path, ['config', 'status.showUntrackedFiles', 'no']);
  writeFileSync(join(workspace.path, 'fix.txt'), 'untracked\n');
  await assert.rejects(merger.pushFixBranch(workspace.path, { branch: 'bugwatch/fix' }), { code: 'dirty_worktree' });
  const fixCommit = commit(workspace.path, 'fix.txt', 'fix');
  assert.deepEqual(await merger.pushFixBranch(workspace.path, { branch: 'bugwatch/fix' }),
    { remote: 'origin', branch: 'bugwatch/fix', commit: fixCommit });
  assert.equal(git(remote, ['rev-parse', 'refs/heads/bugwatch/fix']), fixCommit);

  git(repoRoot, ['config', 'commit.gpgsign', 'true']);
  const result = await merger.mergeAndPush({ ...input, fixCommit, commitMessage: 'Apply BugWatch fix' });
  const { mergeCommit } = result;
  assert.deepEqual(result, { state: 'merged', mergeCommit, previousRemoteHead: base, targetBranch, remote: 'origin' });
  assert.equal(git(remote, ['rev-parse', targetRef]), mergeCommit);
  assert.equal(git(repoRoot, ['rev-list', '--parents', '-n', '1', mergeCommit]), `${mergeCommit} ${base} ${fixCommit}`);
  assert.equal(git(repoRoot, ['show', '-s', '--format=%an:%s', mergeCommit]), 'Fixture:Apply BugWatch fix');
  assert.equal(git(repoRoot, ['rev-parse', 'HEAD']), base);
  assert.equal(ownership.get(resourceKey).active, 0);
  assertMergeWorktreesClean(f);

  assert.deepEqual(await merger.inspectRemote({ repoRoot, targetBranch, mergeCommit }), { remoteHead: mergeCommit, landed: true, exact: true });
  assert.deepEqual(await merger.mergeAndPush({ ...input, fixCommit }),
    { state: 'already_merged', mergeCommit, previousRemoteHead: mergeCommit, targetBranch, remote: 'origin' });
  assert.equal(ownership.get(resourceKey).active, 0);

  const other = join(dir, 'other');
  git(dir, ['clone', remote, other]);
  git(other, ['config', 'user.name', 'Fixture']);
  git(other, ['config', 'user.email', 'fixture@example.invalid']);
  const remoteHead = commit(other, 'followup.txt', 'followup');
  git(other, ['push', 'origin', `HEAD:${targetRef}`]);
  assert.deepEqual(await merger.inspectRemote({ repoRoot, targetBranch, mergeCommit }), { remoteHead, landed: true, exact: false });
  assert.deepEqual(await merger.inspectRemote({ repoRoot, targetBranch, mergeCommit: 'f'.repeat(40) }),
    { remoteHead, landed: false, exact: false });
  assert.deepEqual(await merger.inspectRemote({ repoRoot, targetBranch: 'missing', mergeCommit }),
    { remoteHead: null, landed: false, exact: false });
});

test('blocks main and master by default and permits an explicit opt-in', async t => {
  const { input, merger, remote, repoRoot, workspace, base } = setup(t);
  const fixCommit = commit(workspace.path, 'fix.txt', 'fix');
  for (const branch of ['main', 'master']) {
    git(repoRoot, ['push', 'origin', `HEAD:refs/heads/${branch}`]);
    await assert.rejects(merger.mergeAndPush({ ...input, fixCommit, targetBranch: branch }), { code: 'protected_branch' });
    assert.equal(git(remote, ['rev-parse', `refs/heads/${branch}`]), base);
  }
  const result = await merger.mergeAndPush({ ...input, fixCommit, targetBranch: 'main', allowProtectedTargets: true });
  assert.equal(result.state, 'merged');
  assert.equal(git(remote, ['rev-parse', 'refs/heads/main']), result.mergeCommit);
});

test('reports conflicts without changing the target or leaving a worktree or lock', async t => {
  const f = setup(t), { repoRoot, remote, workspace, merger, input, ownership, resourceKey } = f;
  commit(workspace.path, 'shared.txt', 'fix side');
  commit(repoRoot, 'shared.txt', 'target side');
  const fixCommit = commit(workspace.path, ' conflict.txt', 'fix addition');
  const targetHead = commit(repoRoot, ' conflict.txt', 'target addition');
  git(repoRoot, ['push', 'origin', `HEAD:${targetRef}`]);
  assert.deepEqual(await merger.mergeAndPush({ ...input, fixCommit }),
    { state: 'conflict', conflictedFiles: [' conflict.txt', 'shared.txt'], targetHead, targetBranch, remote: 'origin' });
  assert.equal(git(remote, ['rev-parse', targetRef]), targetHead);
  assert.equal(git(repoRoot, ['status', '--porcelain']), '');
  assert.equal(ownership.get(resourceKey).active, 0);
  assertMergeWorktreesClean(f);
});

test('retries one CAS drift using the new target head and a fallback identity', async t => {
  const f = setup(t), { repoRoot, remote, workspace, merger, input, ownership, resourceKey } = f;
  const fixCommit = commit(workspace.path, 'fix.txt', 'fix');
  const moved = commit(repoRoot, 'arrived.txt', 'arrived');
  git(repoRoot, ['push', 'origin', 'HEAD:refs/heads/arrivals']);
  git(repoRoot, ['config', 'user.name', '']);
  git(repoRoot, ['config', 'user.email', '']);
  moveBefore(t, f, 'ls-remote', [moved]);
  const result = await merger.mergeAndPush({ ...input, fixCommit });
  assert.deepEqual(result, { state: 'merged', mergeCommit: result.mergeCommit, previousRemoteHead: moved, targetBranch, remote: 'origin' });
  assert.equal(git(remote, ['rev-parse', targetRef]), result.mergeCommit);
  assert.equal(git(repoRoot, ['rev-list', '--parents', '-n', '1', result.mergeCommit]), `${result.mergeCommit} ${moved} ${fixCommit}`);
  assert.equal(git(repoRoot, ['show', '-s', '--format=%an <%ae>', result.mergeCommit]), 'Darwin <darwin@local>');
  assert.equal(ownership.get(resourceKey).active, 0);
  assertMergeWorktreesClean(f);
});

test('stops after two CAS drifts and releases ownership', async t => {
  const f = setup(t), { repoRoot, remote, workspace, merger, input, ownership, resourceKey } = f;
  const fixCommit = commit(workspace.path, 'fix.txt', 'fix');
  const first = commit(repoRoot, 'first.txt', 'first arrival');
  const second = commit(repoRoot, 'second.txt', 'second arrival');
  git(repoRoot, ['push', 'origin', 'HEAD:refs/heads/arrivals']);
  moveBefore(t, f, 'ls-remote', [first, second]);
  assert.deepEqual(await merger.mergeAndPush({ ...input, fixCommit }),
    { state: 'remote_moved', expectedRemoteHead: first, actualRemoteHead: second, targetBranch, remote: 'origin' });
  assert.equal(git(remote, ['rev-parse', targetRef]), second);
  assert.equal(ownership.get(resourceKey).active, 0);
  assertMergeWorktreesClean(f);
});

test('keeps ownership after a rejected non-force push and inspects the unknown result', async t => {
  const f = setup(t), { repoRoot, remote, workspace, merger, input, base, ownership, resourceKey } = f;
  const fixCommit = commit(workspace.path, 'fix.txt', 'fix');
  const moved = commit(repoRoot, 'arrived.txt', 'arrived');
  git(repoRoot, ['push', 'origin', 'HEAD:refs/heads/arrivals']);
  moveBefore(t, f, 'push', [moved]);
  const result = await merger.mergeAndPush({ ...input, fixCommit });
  assert.equal(result.state, 'unknown');
  assert.equal(result.expectedRemoteHead, base);
  assert.match(result.error, /failed to push/);
  assert.equal(git(remote, ['rev-parse', targetRef]), moved);
  assert.equal(ownership.get(resourceKey).active, 1);
  assert.equal(ownership.get(resourceKey).owner_id, input.runId);
  await assert.rejects(merger.mergeAndPush({ ...input, runId: randomUUID(), fixCommit }), { code: 'resource_busy' });
  assert.deepEqual(await merger.inspectRemote({ repoRoot, targetBranch, mergeCommit: result.mergeCommit }),
    { remoteHead: moved, landed: false, exact: false });
  assertMergeWorktreesClean(f);
});

test('grants a BugWatch worktree at the requested base, then removes or prunes it', t => {
  const { dir, repoRoot, config, base, workspace, input, parent } = setup(t);
  const branch = 'bugwatch/older';
  commit(repoRoot, 'newer.txt', 'newer checkout');
  const older = createBugWatchWorkspace(config, input.runId, 1, repoRoot, branch, base);
  assert.deepEqual(older, { path: join(parent, `bugwatch-${input.runId}-1`), root: repoRoot, base, branch });
  assert.equal(git(older.path, ['branch', '--show-current']), branch);
  assert.equal(workbenchCwdAllowed(config, older.path), true);
  assert.throws(() => createBugWatchWorkspace(config, input.runId, -1, repoRoot, branch), { code: 'invalid_workspace' });
  assert.throws(() => removeBugWatchWorkspace(config, repoRoot, join(dir, 'bugwatch-outside')), { code: 'invalid_workspace' });
  assert.throws(() => removeBugWatchWorkspace(config, repoRoot, join(parent, 'other')), { code: 'invalid_workspace' });
  const link = join(parent, `bugwatch-${input.runId}-2`);
  symlinkSync(dir, link);
  assert.throws(() => createBugWatchWorkspace(config, input.runId, 2, repoRoot, 'bugwatch/link'), { code: 'invalid_workspace' });
  assert.throws(() => removeBugWatchWorkspace(config, repoRoot, link), { code: 'invalid_workspace' });

  writeFileSync(join(older.path, 'dirty.txt'), 'dirty');
  removeBugWatchWorkspace(config, repoRoot, older.path);
  assert.equal(existsSync(older.path), false);
  assert.equal(workbenchCwdAllowed(config, older.path), false);
  rmSync(workspace.path, { recursive: true });
  removeBugWatchWorkspace(config, repoRoot, workspace.path);
  assert.equal(workbenchCwdAllowed(config, workspace.path), false);
  assert.equal(git(repoRoot, ['worktree', 'list', '--porcelain']).includes(workspace.path), false);
});
