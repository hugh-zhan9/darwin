import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, existsSync, readdirSync, lstatSync, statSync } from 'node:fs';
import { basename, join, relative, isAbsolute } from 'node:path';
import { requireValue, WorkbenchError } from './errors.mjs';
const grants = new WeakMap();
export const within = (root, path) => { const rel = relative(root, path); return rel === '' || !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'); };
export function git(cwd, args) {
  return execFileSync('git', ['--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-C', cwd, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024, env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_TERMINAL_PROMPT: '0' } }).trim();
}
export async function gitAsync(cwd,args) {
  const {stdout}=await promisify(execFile)('git',['--literal-pathspecs','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','gc.auto=0','-C',cwd,...args],{encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024,env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('GIT_'))),GIT_TERMINAL_PROMPT:'0'}});return stdout.trim();
}
export function repository(config, project, path) {
  let allowed, root;
  try {
    allowed = realpathSync(config.projects[project]);
    root = realpathSync(path);
  } catch {
    requireValue(false, 'invalid_repository', '项目或仓库目录不存在。', 400);
  }
  requireValue(within(allowed, root) && git(root, ['rev-parse', '--show-toplevel']) === root, 'invalid_repository', '仓库必须位于已授权项目内且是 Git 根目录。', 400);
  return root;
}
export function grantRepository(config, project, path) {
  const root=repository(config,project,path),map=grants.get(config)??new Map();map.set('repository:'+project+':'+root,root);grants.set(config,map);return root;
}
export function grantWorkspace(config, id, path) {
  const root = realpathSync(path), parent = realpathSync(join(config.stateDir, 'workbench-worktrees'));
  requireValue(within(parent, root) && root !== parent, 'invalid_workspace', '工作区不在本机私有目录。');
  const map = grants.get(config) ?? new Map(); map.set(id, root); grants.set(config, map); return root;
}
export const workbenchCwdAllowed = (config, cwd) => [...(grants.get(config)?.values() ?? [])].includes(cwd);
export function createWorkspace(config, deliveryId, repoIndex, root, branch) {
  requireValue(/^[a-f0-9-]{36}$/.test(deliveryId) && Number.isSafeInteger(repoIndex), 'invalid_workspace', '交付工作区身份无效。');
  const parent = join(config.stateDir, 'workbench-worktrees'); mkdirSync(parent, { recursive: true, mode: 0o700 });
  requireValue(realpathSync(parent)===parent,'invalid_workspace','交付工作区父目录不能包含链接。');
  const path = join(parent, `${deliveryId}-${repoIndex}`), base = git(root, ['rev-parse', 'HEAD']);
  requireValue(branch===undefined||[`god-delivery/${deliveryId.slice(0,12)}`,`task/${deliveryId.slice(0,12)}`].includes(branch),'invalid_workspace','工作区分支身份无效。');
  git(root, branch?['worktree','add','-b',branch,path,base]:['worktree', 'add', '--detach', path, base]);
  return { path: grantWorkspace(config, `${deliveryId}-${repoIndex}`, path), root, base, ...(branch?{branch}:{}) };
}

export function createBugWatchWorkspace(config, runId, repoIndex, root, branch, baseRef = 'HEAD') {
  requireValue(typeof runId === 'string' && /^[a-f0-9-]{36}$/.test(runId) && Number.isSafeInteger(repoIndex) && repoIndex >= 0,
    'invalid_workspace', 'BugWatch 工作区身份无效。', 400);
  requireValue(typeof branch === 'string' && /^[a-zA-Z0-9._/-]{1,120}$/.test(branch) && !branch.includes('..') &&
    !/^[\/.-]/.test(branch) && !branch.endsWith('/') && !branch.endsWith('.lock'), 'invalid_branch', 'Git 分支名无效。', 400);
  const parent = join(config.stateDir, 'workbench-worktrees');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  requireValue(realpathSync(parent) === parent, 'invalid_workspace', 'BugWatch 工作区父目录不能包含链接。');
  const id = `bugwatch-${runId}-${repoIndex}`, path = join(parent, id);
  requireValue(!lstatSync(path, { throwIfNoEntry: false }), 'invalid_workspace', 'BugWatch 工作区路径已存在。');
  const base = git(root, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]);
  git(root, ['worktree', 'add', '-b', branch, path, base]);
  return { path: grantWorkspace(config, id, path), root, base, branch };
}

export function removeBugWatchWorkspace(config, root, worktreePath) {
  const parent = realpathSync(join(config.stateDir, 'workbench-worktrees')), id = basename(worktreePath);
  requireValue(id.startsWith('bugwatch-') && within(parent, worktreePath), 'invalid_workspace', '仅可清理 BugWatch 私有工作区。');
  const entry = lstatSync(worktreePath, { throwIfNoEntry: false });
  if (entry) {
    requireValue(!entry.isSymbolicLink() && realpathSync(worktreePath) === worktreePath, 'invalid_workspace', 'BugWatch 工作区路径不能包含链接。');
    git(root, ['worktree', 'remove', '--force', worktreePath]);
  } else {
    git(root, ['worktree', 'prune']);
  }
  const map = grants.get(config);
  if (map?.get(id) === worktreePath) map.delete(id);
}

// Bounded project discovery; explicit directory selection still passes repository().
export function discoverRepositories(config, project, directory) {
  requireValue(Object.hasOwn(config.projects,project),'project_missing','未知项目。',404);
  const root=projectDirectory(config,project,directory),rows=[];let visited=0,truncated=false;
  const walk=(dir,depth)=>{
    if(lstatSync(dir).isSymbolicLink()||!within(root,realpathSync(dir)))return;
    if(++visited>1000||depth>2){truncated=true;return;}
    if(existsSync(join(dir,'.git'))){rows.push({path:repository(config,project,dir),label:relative(root,dir)||project});return;}
    for(const item of readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)))
      if(item.isDirectory()&&!item.name.startsWith('.')&&!['node_modules','vendor','dist'].includes(item.name))walk(join(dir,item.name),depth+1);
  };walk(root,0);return{repositories:rows,truncated};
}

export function projectDirectory(config,project,path=config.projects[project]) {
  requireValue(Object.hasOwn(config.projects,project),'project_missing','项目不在本机授权配置内。',404);
  requireValue(typeof path==='string'&&path.length>0&&path.length<=8192,'invalid_directory','请选择项目目录。',400);
  let root,allowed;try{root=realpathSync(path);allowed=realpathSync(config.projects[project]);}catch{requireValue(false,'invalid_directory','项目目录不存在。',400);}
  requireValue(within(allowed,root)&&statSync(root).isDirectory(),'invalid_directory','目录必须位于已授权项目内。',400);return root;
}
export function grantDirectory(config,project,path) {
  const root=projectDirectory(config,project,path),map=grants.get(config)??new Map();map.set('directory:'+project+':'+root,root);grants.set(config,map);return root;
}

// Grant one exact member root. Neither the shared parent nor arbitrary descendants
// are execution roots; validate every ancestor before granting a persisted path.
export function roomWorkspacePath(config, deliveryId, memberId, repoIndex) {
  requireValue(/^[a-f0-9-]{36}$/.test(deliveryId) && /^[\w-]{1,100}$/.test(memberId) && Number.isSafeInteger(repoIndex) && repoIndex >= 0, 'invalid_workspace', '成员工作区身份无效。');
  // Logical member IDs remain case-sensitive. A lowercase content-derived key
  // keeps their exact private roots distinct on case-insensitive filesystems.
  const memberKey='m-'+createHash('sha256').update(memberId,'utf8').digest('hex');
  return join(realpathSync(config.stateDir), 'room-worktrees', deliveryId, memberKey, String(repoIndex));
}
export function grantRoomWorkspace(config, deliveryId, memberId, repoIndex, path) {
  const expected = roomWorkspacePath(config, deliveryId, memberId, repoIndex);
  requireValue(path === expected && realpathSync(path) === expected, 'invalid_workspace', '成员工作区必须是对应身份的精确私有根。');
  let parent = config.stateDir;
  for (const part of relative(config.stateDir, expected).split('/')) {
    parent = join(parent, part);
    requireValue(!lstatSync(parent).isSymbolicLink() && lstatSync(parent).isDirectory(), 'invalid_workspace', '成员工作区路径不能包含链接。');
  }
  const map = grants.get(config) ?? new Map(); map.set(`room:${deliveryId}:${memberId}:${repoIndex}`, expected); grants.set(config, map); return expected;
}
export function createRoomWorkspace(config, deliveryId, memberId, repoIndex, root, base) {
  const path = roomWorkspacePath(config, deliveryId, memberId, repoIndex);
  requireValue(/^[a-f0-9]{40,64}$/.test(base) && !existsSync(path), 'workspace_incomplete', '成员目录已存在或基线无效，不能重建覆盖。');
  let parent = realpathSync(config.stateDir);
  for(const part of relative(parent,join(path,'..')).split('/')){parent=join(parent,part);if(!existsSync(parent))mkdirSync(parent,{mode:0o700});requireValue(realpathSync(parent)===parent&&lstatSync(parent).isDirectory()&&!lstatSync(parent).isSymbolicLink(),'invalid_workspace','成员目录父路径不能包含链接。');}
  git(root, ['worktree', 'add', '--detach', path, base]);
  return { path: grantRoomWorkspace(config, deliveryId, memberId, repoIndex, path), root, base };
}

export function room2WorkspacePath(config, roomId, memberName) {
  requireValue(typeof roomId === 'string' && /^[a-f0-9-]{36}$/.test(roomId) &&
    typeof memberName === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(memberName), 'invalid_workspace', '成员工作区身份无效。');
  const memberHash = createHash('sha256').update(memberName).digest('hex').slice(0, 16);
  return join(realpathSync(config.stateDir), 'workbench-worktrees', `room2-${roomId}-${memberHash}`);
}

export function createRoom2Workspace(config, roomId, memberName, repoRoot, branch, baseRef = 'HEAD') {
  requireValue(typeof branch === 'string' && /^[a-zA-Z0-9._/-]{1,120}$/.test(branch) && !branch.includes('..') &&
    !/^[\/.-]/.test(branch) && !branch.endsWith('/') && !branch.endsWith('.lock'), 'invalid_branch', 'Git 分支名无效。', 400);
  const path = room2WorkspacePath(config, roomId, memberName);
  const parent = join(path, '..');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  requireValue(realpathSync(parent) === parent, 'invalid_workspace', '成员工作区父目录不能包含链接。');
  requireValue(!lstatSync(path, { throwIfNoEntry: false }), 'invalid_workspace', '成员工作区路径已存在。');
  const base = git(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]);
  git(repoRoot, ['worktree', 'add', '-b', branch, path, base]);
  return { path: grantWorkspace(config, basename(path), path), root: repoRoot, base, branch };
}

export function grantRoom2Workspace(config, roomId, memberName, worktreePath) {
  requireValue(worktreePath === room2WorkspacePath(config, roomId, memberName) &&
    existsSync(worktreePath) && realpathSync(worktreePath) === worktreePath,
    'invalid_workspace', '成员工作区必须是存在且不包含链接的精确私有根。');
  return grantWorkspace(config, basename(worktreePath), worktreePath);
}

function resolveCommit(repoRoot, ref) {
  if (!ref) return null;
  try {
    return git(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  } catch (error) {
    if (error.status !== 1) throw error;
    return null;
  }
}

export function snapshotRepoBaseline(repoRoot) {
  return { repoRoot, head: resolveCommit(repoRoot, 'HEAD'), dirty: git(repoRoot, ['status', '--porcelain']) !== '' };
}

export function diffSummary(repoRoot, baseCommit, headRef = 'HEAD', maxFiles = 50) {
  if (!existsSync(repoRoot)) return { baseCommit, headCommit: null, filesChanged: 0, insertions: 0, deletions: 0, truncated: false, files: [], indeterminate: true };
  const headCommit = resolveCommit(repoRoot, headRef);
  const summary = { baseCommit, headCommit, filesChanged: 0, insertions: 0, deletions: 0, truncated: false, files: [] };
  const base = resolveCommit(repoRoot, baseCommit);
  if (!base || !headCommit) return { ...summary, indeterminate: true };
  const rows = git(repoRoot, ['diff', '--numstat', '-z', `${base}..${headCommit}`, '--']).split('\0');
  for (let i = 0; i < rows.length - 1; i++) {
    const [, added, deleted, filename] = /^([\d-]+)\t([\d-]+)\t(.*)$/s.exec(rows[i]);
    // With -z, renames have an empty filename followed by the old and new paths.
    if (!filename) i += 2;
    const path = filename || rows[i];
    const insertions = added === '-' ? 0 : Number(added);
    const deletions = deleted === '-' ? 0 : Number(deleted);
    summary.filesChanged++;
    summary.insertions += insertions;
    summary.deletions += deletions;
    if (summary.files.length < maxFiles) summary.files.push({ path, insertions, deletions });
    else summary.truncated = true;
  }
  return summary;
}

export function inspectRoom2Workspace(deliveryCwd, worktreePath, branch) {
  const dirty = existsSync(worktreePath) && git(worktreePath, ['status', '--porcelain']) !== '';
  const ref = `refs/heads/${branch}`;
  try {
    git(deliveryCwd, ['rev-parse', '--verify', '--quiet', ref]);
  } catch (error) {
    if (error.status !== 1) throw error;
    return { dirty, merged: true };
  }
  try {
    git(deliveryCwd, ['merge-base', '--is-ancestor', ref, 'HEAD']);
    return { dirty, merged: true };
  } catch (error) {
    if (error.status == null) throw error;
    return { dirty, merged: false };
  }
}

export function removeRoom2Workspace(config, repoRoot, deliveryCwd, worktreePath, branch, { force = false } = {}) {
  const parent = join(realpathSync(config.stateDir), 'workbench-worktrees'), id = basename(worktreePath);
  requireValue(id.startsWith('room2-') && within(parent, worktreePath), 'invalid_workspace', '仅可清理成员私有工作区。');
  const entry = lstatSync(worktreePath, { throwIfNoEntry: false });
  if (entry) requireValue(!entry.isSymbolicLink() && realpathSync(worktreePath) === worktreePath, 'invalid_workspace', '成员工作区路径不能包含链接。');
  if (!force) {
    const { dirty, merged } = inspectRoom2Workspace(deliveryCwd, worktreePath, branch);
    if (dirty || !merged) throw new WorkbenchError('unmerged_worktree', '该 worktree 存在未提交或未合并到交付工作区的改动；请先合并或传 force: true 强删。', 409);
  }
  if (entry) git(repoRoot, ['worktree', 'remove', '--force', worktreePath]);
  else git(repoRoot, ['worktree', 'prune']);
  let ref;
  try {
    ref = git(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  } catch (error) {
    if (error.status !== 1) throw error;
  }
  if (ref) git(repoRoot, ['branch', '-D', '--', branch]);
  const map = grants.get(config);
  if (map?.get(id) === worktreePath) map.delete(id);
}
