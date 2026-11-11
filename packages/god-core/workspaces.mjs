import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, existsSync, readdirSync, lstatSync, statSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { requireValue } from './errors.mjs';
const grants = new WeakMap();
export const within = (root, path) => { const rel = relative(root, path); return rel === '' || !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'); };
export function git(cwd, args) {
  return execFileSync('git', ['--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-C', cwd, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024, env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_TERMINAL_PROMPT: '0' } }).trim();
}
export async function gitAsync(cwd,args) {
  const {stdout}=await promisify(execFile)('git',['--literal-pathspecs','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','gc.auto=0','-C',cwd,...args],{encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024,env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('GIT_'))),GIT_TERMINAL_PROMPT:'0'}});return stdout.trim();
}
export function repository(config, project, path) {
  const allowed = realpathSync(config.projects[project]), root = realpathSync(path);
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
  const path = join(parent, `${deliveryId}-${repoIndex}`), base = git(root, ['rev-parse', 'HEAD']);
  requireValue(branch===undefined||[`god-delivery/${deliveryId.slice(0,12)}`,`task/${deliveryId.slice(0,12)}`].includes(branch),'invalid_workspace','工作区分支身份无效。');
  git(root, branch?['worktree','add','-b',branch,path,base]:['worktree', 'add', '--detach', path, base]);
  return { path: grantWorkspace(config, `${deliveryId}-${repoIndex}`, path), root, base, ...(branch?{branch}:{}) };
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
