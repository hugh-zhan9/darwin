import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { git, gitAsync, grantWorkspace, removeBugWatchWorkspace } from '../god-core/workspaces.mjs';
import { WorkbenchError, requireValue } from '../god-core/errors.mjs';
import { remoteIdentity } from './test-merge.mjs';

export const PROTECTED_BRANCHES = new Set(['main', 'master', 'prod', 'production', 'live']);

export function validateBranchName(name) {
  requireValue(typeof name === 'string', 'invalid_branch', 'Git 分支名无效。', 400);
  const branch = name.trim();
  requireValue(/^[a-zA-Z0-9._/-]{1,120}$/.test(branch) && !branch.includes('..') &&
    !/^[\/.-]/.test(branch) && !branch.endsWith('/') && !branch.endsWith('.lock'), 'invalid_branch', 'Git 分支名无效。', 400);
  return branch;
}

export function isProtectedBranch(name) {
  return PROTECTED_BRANCHES.has(name.trim().replace(/^refs\/heads\//, '').toLowerCase());
}

export class BranchMerge {
  constructor({ config, ownership = null, now = Date.now } = {}) {
    this.config = config;
    this.ownership = ownership;
    this.now = now;
  }

  async fetchBase(repoRoot, { remote = 'origin', baseBranch }) {
    baseBranch = validateBranchName(baseBranch);
    await gitAsync(repoRoot, ['fetch', '--no-tags', '--', remote, `refs/heads/${baseBranch}`]);
    const baseCommit = git(repoRoot, ['rev-parse', 'FETCH_HEAD^{commit}']);
    const remoteUrl = git(repoRoot, ['remote', 'get-url', '--', remote]);
    return { remote, remoteUrl, baseBranch, baseCommit };
  }

  async pushFixBranch(worktreePath, { remote = 'origin', branch }) {
    branch = validateBranchName(branch);
    if (git(worktreePath, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])) {
      throw new WorkbenchError('dirty_worktree', 'BugWatch 工作区有未提交变更。');
    }
    const head = git(worktreePath, ['rev-parse', 'HEAD']);
    await gitAsync(worktreePath, ['push', '--', remote, `${head}:refs/heads/${branch}`]);
    return { remote, branch, commit: head };
  }

  async mergeAndPush({ runId, repoIndex = 0, repoRoot, fixCommit, targetBranch, remote = 'origin', allowProtectedTargets = false, commitMessage }) {
    requireValue(typeof runId === 'string' && /^[a-f0-9-]{36}$/.test(runId) && Number.isSafeInteger(repoIndex) && repoIndex >= 0,
      'invalid_workspace', 'BugWatch 工作区身份无效。', 400);
    requireValue(typeof fixCommit === 'string' && /^[a-fA-F0-9]{40,64}$/.test(fixCommit), 'invalid_commit', '修复提交无效。', 400);
    fixCommit = fixCommit.toLowerCase();
    targetBranch = validateBranchName(targetBranch);
    if (!allowProtectedTargets && isProtectedBranch(targetBranch)) {
      throw new WorkbenchError('protected_branch', `默认禁止合并到保护分支 ${targetBranch}。`);
    }
    const ref = `refs/heads/${targetBranch}`;
    const remoteUrl = git(repoRoot, ['remote', 'get-url', '--', remote]);
    const resourceKey = `git-ref:${remoteIdentity(remoteUrl)}:${ref}`;
    const owner = this.ownership?.claim(resourceKey, 'bugwatch', runId);
    let keepOwnership = false;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await gitAsync(repoRoot, ['fetch', '--no-tags', '--', remote, ref]);
        const expectedRemoteHead = git(repoRoot, ['rev-parse', 'FETCH_HEAD^{commit}']);
        let alreadyMerged = fixCommit === expectedRemoteHead;
        if (!alreadyMerged) {
          try {
            git(repoRoot, ['merge-base', '--is-ancestor', fixCommit, expectedRemoteHead]);
            alreadyMerged = true;
          } catch (error) {
            if (error.status !== 1) throw error;
          }
        }
        if (alreadyMerged) {
          return { state: 'already_merged', mergeCommit: expectedRemoteHead, previousRemoteHead: expectedRemoteHead, targetBranch, remote };
        }

        const parent = join(this.config.stateDir, 'workbench-worktrees');
        mkdirSync(parent, { recursive: true, mode: 0o700 });
        requireValue(realpathSync(parent) === parent, 'invalid_workspace', 'BugWatch 工作区父目录不能包含链接。');
        const id = `bugwatch-merge-${runId}-${repoIndex}-${attempt}`, mergeDir = join(parent, id);
        requireValue(!lstatSync(mergeDir, { throwIfNoEntry: false }), 'invalid_workspace', 'BugWatch 合并工作区路径已存在。');
        git(repoRoot, ['worktree', 'add', '--detach', mergeDir, expectedRemoteHead]);
        try {
          grantWorkspace(this.config, id, mergeDir);
          let userName;
          try {
            userName = git(mergeDir, ['config', '--get', 'user.name']);
          } catch (error) {
            if (error.status !== 1) throw error;
          }
          const identity = userName ? [] : ['-c', 'user.name=Darwin', '-c', 'user.email=darwin@local'];
          try {
            git(mergeDir, [...identity, '-c', 'commit.gpgsign=false', 'merge', '--no-ff', '-m',
              commitMessage ?? `Merge ${fixCommit} into ${targetBranch}`, fixCommit]);
          } catch (error) {
            const conflicts = git(mergeDir, ['diff', '--name-status', '--diff-filter=U', '-z']);
            if (!conflicts) throw error;
            const conflictedFiles = conflicts.split('\0').filter((_, index) => index % 2 === 1);
            git(mergeDir, ['merge', '--abort']);
            return { state: 'conflict', conflictedFiles, targetHead: expectedRemoteHead, targetBranch, remote };
          }
          const mergeCommit = git(mergeDir, ['rev-parse', 'HEAD']);
          const refs = await gitAsync(mergeDir, ['ls-remote', '--heads', '--', remote, ref]);
          const actualRemoteHead = refs.split('\n').map(row => row.split('\t')).find(([, name]) => name === ref)?.[0] ?? null;
          if (actualRemoteHead !== expectedRemoteHead) {
            if (attempt === 0) continue;
            return { state: 'remote_moved', expectedRemoteHead, actualRemoteHead, targetBranch, remote };
          }
          try {
            await gitAsync(mergeDir, ['push', '--', remote, `${mergeCommit}:${ref}`]);
          } catch (error) {
            keepOwnership = true;
            return { state: 'unknown', mergeCommit, expectedRemoteHead, targetBranch, remote, resourceKey, ownerGeneration: owner?.generation ?? null, error: error.message };
          }
          return { state: 'merged', mergeCommit, previousRemoteHead: expectedRemoteHead, targetBranch, remote };
        } finally {
          removeBugWatchWorkspace(this.config, repoRoot, mergeDir);
        }
      }
    } finally {
      if (owner && !keepOwnership) this.ownership.release(resourceKey, 'bugwatch', runId, owner.generation);
    }
  }

  async inspectRemote({ repoRoot, remote = 'origin', targetBranch, mergeCommit }) {
    targetBranch = validateBranchName(targetBranch);
    requireValue(typeof mergeCommit === 'string' && /^[a-fA-F0-9]{40,64}$/.test(mergeCommit), 'invalid_commit', '合并提交无效。', 400);
    mergeCommit = mergeCommit.toLowerCase();
    const ref = `refs/heads/${targetBranch}`;
    const refs = await gitAsync(repoRoot, ['ls-remote', '--heads', '--', remote, ref]);
    const remoteHead = refs.split('\n').map(row => row.split('\t')).find(([, name]) => name === ref)?.[0] ?? null;
    if (!remoteHead) return { remoteHead, landed: false, exact: false };
    if (remoteHead === mergeCommit) return { remoteHead, landed: true, exact: true };
    try {
      git(repoRoot, ['rev-parse', '--verify', '--quiet', `${remoteHead}^{commit}`]);
    } catch (error) {
      if (error.status !== 1) throw error;
      await gitAsync(repoRoot, ['fetch', '--no-tags', '--', remote, ref]);
    }
    let landed = false;
    try {
      git(repoRoot, ['rev-parse', '--verify', '--quiet', `${mergeCommit}^{commit}`]);
      git(repoRoot, ['merge-base', '--is-ancestor', mergeCommit, remoteHead]);
      landed = true;
    } catch (error) {
      if (error.status !== 1) throw error;
    }
    return { remoteHead, landed, exact: false };
  }
}
