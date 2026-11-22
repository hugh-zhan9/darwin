import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, readlinkSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, resolve, basename, dirname } from 'node:path';
import { fingerprint, relativeFile, within } from './evolution-policy.mjs';
import { workspaceSnapshot } from './workspace.mjs';
import { randomUUID } from 'node:crypto';
import { safeError } from './diagnostics.mjs';

export function evolutionGit(root, args, binary = false, preserveHooks = false) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const hooks = args[0] === 'commit' || preserveHooks ? [] : ['-c', 'core.hooksPath=/dev/null'];
  const result = spawnSync('git', ['--literal-pathspecs', ...hooks, '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', root, ...args],
    { encoding: binary ? null : 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024, env: { ...env, GIT_TERMINAL_PROMPT: '0' } });
  if (result.error || result.status !== 0) throw new Error(`自迭代 Git 操作失败（${args[0]}）：${result.error?.code ?? result.status}。`);
  return binary || args.includes('-z') ? result.stdout : result.stdout.trim();
}
export function createEvolutionWorkspace(root, parent, id, previous) {
  if (!/^[a-f0-9]{32,64}$/.test(id)) throw new Error('自迭代工作副本身份无效。');
  root = realpathSync(root);
  if (evolutionGit(root, ['rev-parse', '--show-toplevel']) !== root) throw new Error('自迭代目标须为 Git 根目录。');
  const sourceHead = evolutionGit(root, ['rev-parse', 'HEAD']);
  if (evolutionGit(root, ['status', '--porcelain', '--untracked-files=no'])) throw new Error('目标存在已跟踪的未提交改动，未创建工作副本。');
  let base = sourceHead;
  if (previous?.commit) {
    if (previous.sourceHead === sourceHead) base = previous.commit;
    else if (evolutionGit(root, ['merge-base', previous.commit, sourceHead]) !== previous.commit) throw new Error('源码主线与已安装版本分叉，未自动合并。');
  }
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const workspace = join(realpathSync(parent), id), branch = `god-evolution/${id}`;
  if (existsSync(workspace)) throw new Error('自迭代工作副本已存在，不重放创建。');
  evolutionGit(root, ['worktree', 'add', '-b', branch, workspace, base]);
  return { workspace: realpathSync(workspace), branch, base, sourceHead, commitChecks: captureCommitChecks(workspace) };
}
export function captureCommitChecks(workspace) {
  const path = resolve(workspace, evolutionGit(workspace, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'], false, true));
  const configurationHash = fingerprint(evolutionGit(workspace, ['config', '--null', '--list', '--show-origin'], true, true));
  const files = [], seen = new Set(); let bytes = 0;
  function collect(file, name = '', depth = 0) {
    if (depth > 12 || files.length > 1024) throw new Error('提交钩子目录超过核对预算。');
    let stat; try { stat = lstatSync(file); } catch (error) { if (error.code === 'ENOENT') { files.push({ name, absent: true }); return; } throw error; }
    if (stat.isSymbolicLink()) {
      files.push({ name, link: readlinkSync(file) });
      try { const target = realpathSync(file); collect(target, name + '@target', depth + 1); }
      catch (error) { if (error.code === 'ENOENT') files.push({ name, dangling: true }); else throw error; }
    } else if (stat.isDirectory()) {
      const canonical = realpathSync(file);
      if (seen.has(canonical)) { files.push({ name, cycle: canonical }); return; }
      seen.add(canonical);
      for (const entry of readdirSync(file).sort()) collect(join(file, entry), name ? name + '/' + entry : entry, depth + 1);
    } else if (stat.isFile()) {
      if ((bytes += stat.size) > 16 * 1024 * 1024) throw new Error('提交钩子内容超过核对预算。');
      files.push({ name, hash: fingerprint(readFileSync(file)), mode: stat.mode & 0o777 });
    } else if (name) throw new Error('提交钩子不能包含特殊设备文件。');
    // A root /dev/null is the owner's explicit hooks-disabled configuration.
  }
  collect(path);
  return { path, configurationHash, files };
}
export function validateEvolutionWorkspace(recipe, parent, row) {
  if (!row.workspace || !within(realpathSync(parent), row.workspace) || resolve(parent, row.id) !== row.workspace || realpathSync(row.workspace) !== row.workspace) throw new Error('自迭代工作副本不属于本次候选。');
  const common = path => realpathSync(evolutionGit(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  if (common(recipe.root) !== common(row.workspace) || evolutionGit(row.workspace, ['symbolic-ref', '--short', 'HEAD']) !== `god-evolution/${row.id}`) throw new Error('自迭代 Git 目标或分支已变化。');
  return row.workspace;
}
export function assertEvolutionVersion(workspace, expectedHead, snapshotId) {
  if (evolutionGit(workspace, ['rev-parse', 'HEAD']) !== expectedHead || workspaceSnapshot(workspace).id !== snapshotId) throw new Error('自迭代源码或提交版本已变化，验证结论失效。');
}
export function assertCanonicalSource(recipe, head) {
  if (!head || evolutionGit(recipe.root, ['rev-parse', 'HEAD']) !== head || evolutionGit(recipe.root, ['status', '--porcelain', '--untracked-files=no'])) throw new Error('原项目提交或用户工作已变化，未安装旧基线。');
  const inputs = [...new Set(recipe.files.flatMap(unit => unit.inputs))];
  const untracked = evolutionGit(recipe.root, ['ls-files', '--others', '-z', '--', ...inputs]).split('\0').filter(Boolean);
  if (untracked.some(path => basename(path) !== '.DS_Store' && recipe.files.some(unit => unit.inputs.some(prefix => path === prefix || path.startsWith(prefix + '/'))))) throw new Error('原项目出现未提交的功能输入，未覆盖其运行版本。');
}
export function createEvolutionBuild(root, parent, id, commit) {
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const buildId = id + '-' + randomUUID(), buildWorkspace = join(realpathSync(parent), buildId);
  evolutionGit(root, ['worktree', 'add', '--detach', buildWorkspace, commit]);
  return { buildId, buildWorkspace: realpathSync(buildWorkspace) };
}
export function validateEvolutionBuild(recipe, parent, row) {
  if (!new RegExp('^' + row.id + '-[a-f0-9-]{36}$').test(row.buildId ?? '') || resolve(parent, row.buildId) !== row.buildWorkspace || realpathSync(row.buildWorkspace) !== row.buildWorkspace) throw new Error('构建目录不属于本次候选。');
  const common = path => realpathSync(evolutionGit(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  if (common(recipe.root) !== common(row.buildWorkspace) || evolutionGit(row.buildWorkspace, ['rev-parse', '--abbrev-ref', 'HEAD']) !== 'HEAD') throw new Error('构建目录的 Git 身份已变化。');
  assertEvolutionVersion(row.buildWorkspace, row.commit, row.snapshotId);
  return row.buildWorkspace;
}
export function evolutionChanges(workspace, base) {
  const tracked = evolutionGit(workspace, ['diff', '--name-only', '-z', base]).split('\0').filter(Boolean);
  const untracked = evolutionGit(workspace, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  return [...new Set([...tracked, ...untracked])].map(relativeFile);
}
const covered = (prefix, file) => file === prefix || file.startsWith(prefix + '/');
export function assertInstallationCoverage(recipe, changed) {
  const inputs = recipe.files.flatMap(file => file.inputs);
  const missing = changed.filter(file => ![...inputs, ...recipe.sourceOnly].some(prefix => covered(prefix, file)));
  if (missing.length) throw new Error('改动没有完整安装映射：' + missing.slice(0, 10).join(', '));
}
export function commitEvolution(workspace, base, snapshotId, title, commitChecks) {
  assertEvolutionVersion(workspace, base, snapshotId);
  if (!commitChecks || fingerprint(captureCommitChecks(workspace)) !== fingerprint(commitChecks)) throw new Error('提交检查配置在执行期间变化，未跳过或执行新钩子。');
  if (evolutionGit(workspace, ['diff', '--cached', '--name-only'])) throw new Error('执行者修改了暂存区，未自动提交。');
  const changed = evolutionChanges(workspace, base);
  if (!changed.length) throw new Error('自迭代没有源码改动，未创建空提交。');
  evolutionGit(workspace, ['diff', '--check']);
  evolutionGit(workspace, ['add', '--all', '--', ...changed]);
  assertEvolutionVersion(workspace, base, snapshotId);
  evolutionGit(workspace, ['commit', '-m', `evolution: ${safeError(title).replace(/[\r\n]/g, ' ').slice(0, 120)}`]);
  const commit = evolutionGit(workspace, ['rev-parse', 'HEAD']);
  assertEvolutionVersion(workspace, commit, snapshotId);
  if (fingerprint(captureCommitChecks(workspace)) !== fingerprint(commitChecks)) throw new Error('提交钩子或配置已变化，未进入安装。');
  return commit;
}
// Delivery candidates are data, not a Git checkout recipe. The old checkout,
// status, stage and commit operations can run configured filters/hooks; keep
// their chat semantics, but materialize only ordinary, explicitly bound blobs
// for the delivery executor. Never use the canonical checkout's index.
const objectId = s => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
const insist = ok => { if (!ok) throw Error('工具源码、工作副本或已审查的 Git 版本不匹配。'); };
const objectReadLimit = 4 * 1024 * 1024;
const formalInputLimit = 64 * 1024 * 1024;
// Must match the input roots enumerated by scripts/build-app.mjs. This is
// fixed by the host, not by candidate configuration or a candidate manifest.
const nativeInputDirectories = new Set(['src','bin','packages','scripts','assets']);
const nativeInputFiles = new Set(['package.json','package-lock.json']);
const nativeInputRoots = [...nativeInputDirectories,...nativeInputFiles];
const nativePathKey = path => path.normalize('NFC').toLowerCase();
function objectGit(root,args,{input,index,raw=false,maxBuffer=objectReadLimit}={}) {
  const r=spawnSync('/usr/bin/git',['--literal-pathspecs','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','gc.auto=0','-c','maintenance.auto=false','-c','commit.gpgsign=false','-C',root,...args],{
    cwd:'/',env:{PATH:'/usr/bin:/bin',LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ALLOW_PROTOCOL:'',GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_TERMINAL_PROMPT:'0',GIT_AUTHOR_NAME:'Darwin repair',GIT_AUTHOR_EMAIL:'repair@localhost.invalid',GIT_COMMITTER_NAME:'Darwin repair',GIT_COMMITTER_EMAIL:'repair@localhost.invalid',...(index&&{GIT_INDEX_FILE:index})},input,maxBuffer,timeout:15000});
  insist(!r.error && r.status===0);return raw?r.stdout:r.stdout.toString('utf8').trim();
}
function nativeTreeEntries(root,tree,recursive=false){
  // Deliberately omit -l: establish authorization from tree metadata before
  // any blob lookup (including a size lookup) for a recipe member.
  const args=recursive?['ls-tree','-r','-t','-z',tree,'--',...nativeInputRoots]:['ls-tree','-z',tree];
  const bytes=objectGit(root,args,{raw:true});
  const text=bytes.toString('utf8'), entries=text.split('\0');
  insist(Buffer.from(text).equals(bytes) && entries.pop()==='');
  return entries.map(entry=>{
    const match=/^([0-7]{6}) (\w+) ([a-f0-9]+)\t(.+)$/s.exec(entry);
    insist(match && objectId(match[3]));
    return {mode:match[1],type:match[2],oid:match[3],path:match[4]};
  });
}
function assertNativeTreeModes(root,tree,subtrees){
  // ls-tree renders canonicalized modes (e.g. 100664 as 100644). Read only
  // tree objects, never blobs, to reject unsupported raw modes as well.
  const trees=[...new Set([tree,...subtrees])];
  const input=trees.map(oid=>oid+'^{tree}\n').join('');
  const bytes=objectGit(root,['cat-file','--batch'],{raw:true,input});
  let offset=0;
  for(const oid of trees){
    const headerEnd=bytes.indexOf(10,offset);
    insist(headerEnd>=offset);
    const header=/^([a-f0-9]+) tree (\d+)$/.exec(bytes.toString('latin1',offset,headerEnd));
    insist(header?.[1]===oid);
    const start=headerEnd+1, end=start+Number(header[2]);
    insist(end<bytes.length && bytes[end]===10);
    const data=bytes.subarray(start,end);
    for(let pos=0;pos<data.length;){
      const space=data.indexOf(32,pos), zero=data.indexOf(0,pos), next=zero+1+oid.length/2;
      insist(space>pos && space<zero && next<=data.length);
      if(subtrees.has(oid) || nativeInputRoots.includes(data.toString('utf8',space+1,zero))){
        const mode=data.toString('latin1',pos,space);
        insist(mode==='40000' || mode==='100644' || mode==='100755');
      }
      pos=next;
    }
    offset=end+1;
  }
  insist(offset===bytes.length);
}
export class DeliveryToolRepository {
  constructor(root) {this.root=root;}
  head(){return objectGit(this.root,['rev-parse','--verify','HEAD^{commit}']);}
  publicationObjects(reviewed){
    insist(this.matches(reviewed));
    const dir=objectGit(this.root,['rev-parse','--path-format=absolute','--git-path','objects']);
    insist(realpathSync(dir)===dir && !/[\r\n]/.test(dir) && lstatSync(dir).isDirectory());
    return dir;
  }
  assertNoUnboundChecks(){
    // Do not silently skip a configured project/user check, and never execute
    // it on the host. Checking names and metadata is sufficient to stop.
    const hooks=evolutionGit(this.root,['rev-parse','--path-format=absolute','--git-path','hooks'],false,true);
    if(hooks!=='/dev/null' && existsSync(hooks))insist(realpathSync(hooks)===hooks && readdirSync(hooks).every(n=>n.endsWith('.sample') || !(lstatSync(join(hooks,n)).mode&0o111)));
    insist(evolutionGit(this.root,['config','--type=bool','--default=false','--get','commit.gpgsign'],false,true)==='false');
  }
  #blobEntry(tree,path){
    insist(objectId(tree));relativeFile(path);
    const entry=objectGit(this.root,['ls-tree','-l','-z',tree,'--',path],{raw:true}).toString();
    const match=/^(100644|100755) blob ([a-f0-9]+) +([0-9]+)\t([^\0]+)\0$/.exec(entry);
    insist(match && match[4]===path && objectId(match[2]));
    return {path,mode:match[1],oid:match[2],size:Number(match[3])};
  }
  #readBlob({path,mode,oid,size},maxBuffer){
    const bytes=objectGit(this.root,['cat-file','blob',oid],{raw:true,maxBuffer});
    insist(bytes.length===size);
    return {path,mode,sha256:fingerprint(bytes),bytes};
  }
  blob(head,path){
    const entry=this.#blobEntry(head,path);
    insist(entry.size<=1024*1024);
    return this.#readBlob(entry);
  }
  #assertFormalBuildInputs(commit,tree,paths){
    insist(objectId(commit) && objectId(tree) && objectGit(this.root,['rev-parse',commit+'^{commit}'])===commit &&
      objectGit(this.root,['rev-parse',commit+'^{tree}'])===tree && Array.isArray(paths) && paths.length>0 && paths.length<=512 &&
      new Set(paths.map(path=>relativeFile(path).toLowerCase())).size===paths.length);
  }
  #readFormalBuildInputs(tree,paths){
    const entries=paths.map(path=>this.#blobEntry(tree,path));
    const fileLimit=8*1024*1024;
    insist(entries.every(entry=>entry.size<=fileLimit) && entries.reduce((total,entry)=>total+entry.size,0)<=formalInputLimit);
    return entries.map(entry=>this.#readBlob(entry,fileLimit));
  }
  formalBuildInputs({commit,tree,paths}){
    this.#assertFormalBuildInputs(commit,tree,paths);
    return this.#readFormalBuildInputs(tree,paths);
  }
  formalNativeBuildInputs({commit,tree,paths}){
    insist(objectGit(this.root,['rev-parse','--show-prefix'])==='');
    this.#assertFormalBuildInputs(commit,tree,paths);
    // A literal pathspec would hide an alias beside a fixed input root.
    for(const {path} of nativeTreeEntries(this.root,tree)){
      const key=nativePathKey(path);
      insist(!nativeInputRoots.includes(key) || key===path);
    }
    const pending=new Set(paths), seen=new Set(), completeRoots=new Set(), subtrees=new Set();
    for(const {path,mode,type,oid} of nativeTreeEntries(this.root,tree,true)){
      const key=nativePathKey(relativeFile(path)), slash=path.indexOf('/');
      const root=slash<0?path:path.slice(0,slash), subtree=nativeInputDirectories.has(root);
      insist(!seen.has(key) && !path.includes('\\') && !key.split('/').includes('.git'));
      seen.add(key);
      if(type==='tree'){
        insist(mode==='040000' && subtree);
        subtrees.add(oid);
        continue;
      }
      insist(type==='blob' && (mode==='100644' || mode==='100755') &&
        (slash<0?nativeInputFiles.has(path):subtree) && pending.delete(path));
      completeRoots.add(root);
    }
    insist(pending.size===0 && completeRoots.size===nativeInputRoots.length);
    assertNativeTreeModes(this.root,tree,subtrees);
    return this.#readFormalBuildInputs(tree,paths);
  }
  workspace(dir,head,files,permit){
    insist(objectId(head) && !existsSync(dir));permit();mkdirSync(dirname(dir),{recursive:true,mode:0o700});
    insist(realpathSync(dirname(dir))===dirname(dir));permit();objectGit(this.root,['worktree','add','--detach','--no-checkout',dir,head]);
    const paths=files.map(f=>f.path);
    for(const {path,sha256} of files){const entry=this.blob(head,path);insist(entry.sha256===sha256 && paths.filter(p=>p.toLowerCase()===path.toLowerCase()).length===1);
      const dest=join(dir,path);insist(within(dir,dest));permit();mkdirSync(dirname(dest),{recursive:true,mode:0o700});insist(realpathSync(dirname(dest))===dirname(dest));permit();writeFileSync(dest,entry.bytes,{flag:'wx',mode:entry.mode==='100755'?0o700:0o600});}
    this.assertWorkspace(dir,head);
  }
  assertWorkspace(dir,head){insist(realpathSync(dir)===dir && objectGit(dir,['rev-parse','--show-toplevel'])===dir && objectGit(dir,['rev-parse','--abbrev-ref','HEAD'])==='HEAD' && objectGit(dir,['rev-parse','HEAD'])===head && objectGit(dir,['rev-parse','--path-format=absolute','--git-common-dir'])===objectGit(this.root,['rev-parse','--path-format=absolute','--git-common-dir']));}
  // The only effect on the source repository here is immutable object storage.
  // Create the approved ref separately, with its exact commit in the intent.
  proposedTree(parent,head,path,bytes,permit){
    const original=this.blob(head,path);insist(fingerprint(bytes)!==original.sha256);
    const index=join(parent,'tool-index-'+randomUUID());
    try{permit();objectGit(this.root,['read-tree',head],{index});permit();const blob=objectGit(this.root,['hash-object','-w','--no-filters','--stdin'],{input:bytes});
      permit();objectGit(this.root,['update-index','--cacheinfo',original.mode,blob,path],{index});permit();const tree=objectGit(this.root,['write-tree'],{index});insist(objectId(tree));
      const changed=objectGit(this.root,['diff-tree','--no-renames','--no-ext-diff','--no-textconv','--no-commit-id','--name-only','-r','-z',head,tree],{raw:true});
      const reviewed=this.blob(tree,path);insist(changed.equals(Buffer.from(path+'\0')) && reviewed.mode===original.mode && reviewed.bytes.equals(bytes));return tree;
    }finally{if(existsSync(index))unlinkSync(index);}
  }
  commitObject(base,tree,repairRef,permit){insist(objectId(base)&&objectId(tree));permit();const commit=objectGit(this.root,['commit-tree',tree,'-p',base,'-m','Delivery repair '+repairRef]);insist(objectId(commit));return commit;}
  promote(ref,commit,permit){insist(/^refs\/heads\/darwin-delivery-repair\/[a-f0-9-]{36}$/.test(ref)&&objectId(commit));try{permit();}catch(cause){throw Object.assign(Error('提交授权或审查版本失效，未更新分支。',{cause}),{code:'tool_ref_not_submitted'});}objectGit(this.root,['update-ref','--no-deref',ref,commit,'0'.repeat(commit.length)]);}
  matches({ref,commit,tree,base}){try{return objectId(commit) && objectGit(this.root,['for-each-ref','--format=%(refname) %(objectname) %(objecttype):%(symref)',ref])===`${ref} ${commit} commit:` && objectGit(this.root,['rev-parse',commit+'^{tree}'])===tree && objectGit(this.root,['rev-list','--parents','-n','1',commit])===commit+' '+base;}catch{return false;}}
}
function walkFiles(root, relative = '') {
  const path = relative ? join(root, relative) : root, stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error('准备产物不能包含符号链接。');
  if (stat.isFile()) {
    if (stat.size > 256 * 1024 * 1024) throw new Error('单个准备产物超过核对预算。');
    return [{ path, relative, hash: fingerprint(readFileSync(path)), size: stat.size, mode: stat.mode & 0o777 }];
  }
  if (!stat.isDirectory()) throw new Error('准备产物不是普通文件或目录。');
  return readdirSync(path).sort().flatMap(name => walkFiles(root, relative ? relative + '/' + name : name));
}
function blockFile(path, block, installed = false) {
  let content = readFileSync(path, 'utf8');
  if (installed) {
    const expression = new RegExp(`<!-- loopx:managed:block ${block} -->([\\s\\S]*?)<!-- /loopx:managed:block ${block} -->`, 'g');
    const matches = [...content.matchAll(expression)];
    if (matches.length !== 1) throw new Error('托管文档块缺失或重复。');
    content = matches[0][1];
  }
  const bytes = Buffer.from(content.trim());
  return { relative: '', hash: fingerprint(bytes), size: bytes.length, mode: 0 };
}
export function artifactManifest(workspace, recipe) {
  let count = 0, total = 0;
  return recipe.files.map(unit => {
    const source = resolve(workspace, unit.from);
    if (!within(workspace, source) || realpathSync(source) !== source) throw new Error('准备产物路径越界或含符号链接。');
    const directory = statSync(source).isDirectory();
    if (unit.block) {
      if (directory) throw new Error('托管文档块必须来自一个普通文件。');
      return { from: unit.from, to: unit.to, block: unit.block, directory: false, files: [blockFile(source, unit.block)] };
    }
    const files = walkFiles(source).map(({ relative, hash, size, mode }) => {
      if (++count > 10000 || (total += size) > 1024 * 1024 * 1024) throw new Error('准备产物超过核对预算。');
      return { relative, hash, size, mode };
    });
    if (!files.length) throw new Error('准备产物为空。');
    return { from: unit.from, to: unit.to, directory, files };
  });
}
export function verifyInstalledArtifacts(manifest) {
  for (const unit of manifest) {
    if (unit.absent) {
      try { lstatSync(unit.to); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      throw new Error('原本缺失的安装目标已有新文件，未覆盖：' + unit.to);
    }
    // A configured launcher/directory may itself be a symlink (governed skill installs).
    const target = realpathSync(unit.to);
    const files = unit.block ? [blockFile(target, unit.block, true)] : walkFiles(target).map(({ relative, hash, size, mode }) => ({ relative, hash, size, mode }));
    if (statSync(target).isDirectory() !== unit.directory || fingerprint(files) !== fingerprint(unit.files)) throw new Error('实际安装内容与完整准备产物不一致：' + unit.to);
  }
}
export function assertInstalledBaseline(workspace, base, recipe, previous = []) {
  const expected = [];
  for (const unit of recipe.files) {
    let present = true;
    try { lstatSync(unit.to); } catch (error) { if (error.code !== 'ENOENT') throw error; present = false; }
    if (!present) { expected.push({ from: unit.from, to: unit.to, absent: true }); continue; }
    let baseline = previous.find(item => item.from === unit.from && item.to === unit.to && item.block === unit.block);
    if (!baseline) {
      const entries = evolutionGit(workspace, ['ls-tree', '-r', '-z', base, '--', unit.from]).split('\0').filter(Boolean).map(line => {
        const [metadata, path] = line.split('\t'), [mode, type, blob] = metadata.split(' ');
        if (type !== 'blob' || mode === '120000') throw new Error('安装基线不能包含符号链接。');
        return { path, blob, mode: parseInt(mode, 8) & 0o777 };
      });
      // Generated binaries have no Git source blob; explicit owner recipes own them.
      if (!entries.length) {
        if (evolutionGit(workspace, ['ls-tree', '-r', '-z', 'HEAD', '--', unit.from])) throw new Error('新的源码安装单元已被未知文件占用，未覆盖：' + unit.to);
        const actual = realpathSync(unit.to);
        expected.push({ from: unit.from, to: unit.to, directory: statSync(actual).isDirectory(), files: walkFiles(actual).map(({ relative, hash, size, mode }) => ({ relative, hash, size, mode })) });
        continue;
      }
      const directory = !(entries.length === 1 && entries[0].path === unit.from);
      baseline = { from: unit.from, to: unit.to, directory, ...(unit.block ? { block: unit.block } : {}), files: entries.map(entry => {
        const bytes = evolutionGit(workspace, ['cat-file', 'blob', entry.blob], true);
        if (unit.block) { const body = Buffer.from(bytes.toString('utf8').trim()); return { relative: '', hash: fingerprint(body), size: body.length, mode: 0 }; }
        return { relative: directory ? entry.path.slice(unit.from.length + 1) : '', hash: fingerprint(bytes), size: bytes.length, mode: entry.mode };
      }) };
    }
    try { verifyInstalledArtifacts([baseline]); } catch { throw new Error('安装目标有定制、漂移或未知版本，未覆盖：' + unit.to); }
    expected.push(baseline);
  }
  return expected;
}
