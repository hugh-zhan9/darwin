import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const actionNames = ['list', 'search', 'read', 'edit', 'check', 'finish', 'ask'];
const hash = x => createHash('sha256').update(x).digest('hex');
const maxBytes = 64 * 1024;
const blocked = /^(?:node_modules|dist|build|vendor|credentials?|secrets?|config\.json|auth\.json|id_(?:rsa|dsa|ecdsa|ed25519)|private[_-]?key)(?:$|[.])/i;
const keyLike = /\.(?:env|pem|key|p12|pfx|sqlite|db)$/i;
function visible(part) {
  return /^[\p{L}\p{N}_][\p{L}\p{N} _.-]{0,99}$/u.test(part) && !blocked.test(part) && !keyLike.test(part);
}
export function isSafeProjectRelativePath(path){
  return typeof path==='string'&&path.length>0&&path.length<=240&&path.split('/').every(visible);
}
function pathAt(root, path, directory = false) {
  if (path === '.' && directory) return root;
  if (!isSafeProjectRelativePath(path))
    throw new Error('只允许项目内的普通相对路径。');
  let current = root;
  const parts = path.split('/');
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    const st = fs.lstatSync(current);
    if (fs.realpathSync(current) !== current || (i + 1 < parts.length || directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1))
      throw new Error('不允许符号链接、硬链接或越界路径。');
  }
  return current;
}
const stamp = s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
function sample(root, path) {
  const target = pathAt(root, path);
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maxBytes)) throw new Error('只允许不超过 64 KiB 的普通文本文件。');
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let n = 0;
    while (n < bytes.length) {
      const read = fs.readSync(fd, bytes, n, bytes.length - n, n);
      if (!read) break;
      n += read;
    }
    if (n !== Number(before.size) || stamp(before) !== stamp(fs.fstatSync(fd, { bigint: true })) ||
        stamp(before) !== stamp(fs.lstatSync(pathAt(root,path), { bigint: true }))) throw new Error('文件在读取时发生变化。');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0,n));
    if (text.includes('\u0000')) throw new Error('只允许普通文本。');
    return { text, target, stat: before, digest: hash(bytes.subarray(0,n)), identity: stamp(before) };
  } finally { fs.closeSync(fd); }
}
function git(root,args) {
  const r=spawnSync('/usr/bin/git',['--no-optional-locks','--literal-pathspecs','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null','-C',root,...args],{
    shell:false,encoding:'utf8',timeout:2000,maxBuffer:256*1024,
    env:{PATH:'/usr/bin:/bin',LANG:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
      GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:'',GIT_TERMINAL_PROMPT:'0'},
  });
  if(r.status!==0||r.error)throw new Error('无法安全读取 Git 跟踪状态。');
  return r.stdout;
}
export function assertProjectRoot(root,{write=false}={}) {
  if(git(root,['rev-parse','--show-toplevel']).trimEnd()!==root)throw new Error('项目必须是 Git 工作树根。');
  if(!write)return;
  const gitDir=git(root,['rev-parse','--absolute-git-dir']).trimEnd(), common=resolve(root,git(root,['rev-parse','--git-common-dir']).trimEnd());
  if(gitDir===common||!gitDir.startsWith(join(common,'worktrees')+'/')||!fs.lstatSync(join(root,'.git')).isFile())
    throw new Error('编辑仅可在明确选择的独立 Git linked worktree 中启用。');
}
// Bind a Git-backed bare session to its starting directory, never to the
// repository root as a tool path. Git pathspecs and results stay relative to cwd.
export function inspectCwdWorkspace(cwd) {
  try {
    const top=git(cwd,['rev-parse','--show-toplevel']).trimEnd();
    const prefix=git(cwd,['rev-parse','--show-prefix']).trimEnd();
    const rel=relative(top,cwd);
    if(!isAbsolute(top)||fs.realpathSync(top)!==top||isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)||
      prefix!==(rel?rel.split(sep).join('/')+'/':''))return null;
    return {top,prefix};
  }catch{return null;}
}
function trackedEntries(root, path = '.') {
  const stdout=git(root,['ls-files','--stage','-z','--',path]), rows=stdout.split('\0').filter(Boolean);
  return rows.flatMap(row=>{
    const cut=row.indexOf('\t'), name=row.slice(cut+1);
    return cut>0&&/^100(?:644|755) [0-9a-f]+ 0$/.test(row.slice(0,cut))&&name.split('/').every(visible)?[{name,indexEntry:row.slice(0,cut)}]:[];
  });
}
function enumerate(root, prefix = '.') {
  pathAt(root,prefix,true);
  const files=trackedEntries(root,prefix).map(row=>row.name);
  const results=[];
  for(const path of files.slice(0,200)) {
    try {pathAt(root,path);results.push(path);} catch { /* no symlinks or disappeared paths */ }
    if(results.length>=100)break;
  }
  return { results, limited: files.length>200||results.length>=100 };
}
function requireTracked(root,path) {
  pathAt(root,path);
  const rows=trackedEntries(root,path);
  if(rows.length!==1||rows[0].name!==path)throw new Error('仅允许 Git 跟踪的无冲突普通文件。');
  return rows[0].indexEntry;
}
function only(args, keys) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k=>!keys.includes(k)))
    throw new Error('工具参数无效。');
}
function bounded(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\u0000');
}
export function projectDigest(root,path){try{return sample(root,path).digest;}catch{return null;}}
// Never let Git stat-cache flags or filters turn a dirty preimage into an
// automatic approval. Compare exact sampled bytes to the current HEAD blob.
export function eligibleForAutomaticEdit(root,path,digest) {
  try {
    const index=requireTracked(root,path);
    const [mode,oid]=index.split(' ');
    if(mode!=='100644')return false;
    const head=git(root,['ls-tree','-z','HEAD','--',path]);
    if(!head.startsWith(mode+' blob '+oid+'\t')||head.split('\0').filter(Boolean).length!==1)return false;
    if(hash(git(root,['cat-file','blob',oid]))!==digest)return false;
    return hasOrdinaryEditMetadata(root,path,digest)&&requireTracked(root,path)===index;
  }catch{return false;}
}
export function hasOrdinaryEditMetadata(root,path,digest) {
  try {
    const file=sample(root,path), directory=fs.lstatSync(dirname(file.target),{bigint:true});
    if(file.digest!==digest||file.stat.uid!==BigInt(process.getuid())||file.stat.gid!==BigInt(process.getgid())||
       ![0o600n,0o644n].includes(file.stat.mode&0o7777n)||directory.uid!==file.stat.uid||
       (directory.mode&0o022n))return false;
    const parent=dirname(file.target), environment={PATH:'/usr/bin:/bin',LC_ALL:'C'};
    // Atomic replacement cannot safely preserve unfamiliar metadata. Use a
    // platform xattr-name probe (never values) and fail closed if unavailable.
    const attributes=process.platform==='darwin'?
      [file.target,parent].every(target=>{
        const probe=spawnSync('/usr/bin/xattr',[target],{env:environment,encoding:'utf8',timeout:1000,maxBuffer:8192});
        return probe.status===0&&!probe.stdout&&!probe.stderr;
      }):
      process.platform==='linux'&&spawnSync('/usr/bin/python3',
        ['-I','-S','-B','-c','import os,sys; sys.exit(any(os.listxattr(p, follow_symlinks=False) for p in sys.argv[1:]))',file.target,parent],
        {env:environment,stdio:'ignore',timeout:1000}).status===0;
    if(!attributes)return false;
    const listing=(target,pattern)=>{
      const metadata=spawnSync('/bin/ls',[process.platform==='darwin'?'-ldOn':'-ldn',target],{
        env:environment,encoding:'utf8',timeout:1000,maxBuffer:8192,
      });
      return metadata.status===0&&pattern.test(metadata.stdout)&&
        (process.platform!=='darwin'||metadata.stdout.split(/\s+/)[4]==='-');
    };
    return listing(file.target,/^-rw-(?:r--|---)(?:r--|---) /)&&listing(parent,/^drwx[rwx-]{6} /);
  }catch{return false;}
}
export function trackedProjectDigest(root,path) {
  try {
    requireTracked(root,path);
    const {digest}=sample(root,path);
    requireTracked(root,path);
    return digest;
  } catch {return null;}
}

// Fixed host verifier. No project code, schema hooks, models, or shell run.
export function parseJsonExpectation(path,pointer,expectedJson) {
  if(typeof path!=='string'||path.length>240||!path.endsWith('.json')||!path.split('/').every(visible)||
      typeof pointer!=='string'||pointer.length>256||!pointer.startsWith('/')||/~(?![01])/.test(pointer)||
      /[\u0000-\u001f\u007f-\u009f]/.test(pointer)||typeof expectedJson!=='string'||expectedJson.length>512)
    throw new Error('JSON 验收需要项目内普通 .json 路径、以 / 开头的 JSON Pointer 和 JSON 标量。');
  let expected;
  try {expected=JSON.parse(expectedJson);}catch{throw new Error('JSON 验收目标必须是有效 JSON 标量。');}
  if(expected!==null&&typeof expected!=='string'&&typeof expected!=='boolean'&&
      !(typeof expected==='number'&&Number.isFinite(expected)&&(!Number.isInteger(expected)||Number.isSafeInteger(expected))))
    throw new Error('JSON 验收仅支持 null、字符串、布尔值和有界数字。');
  return {path,pointer,expected,parts:pointer.slice(1).split('/').map(x=>x.replace(/~1/g,'/').replace(/~0/g,'~'))};
}
export function verifyJsonExpectation(root,{path,pointer,expected,parts}) {
  const evidence={profile:'json-scalar/v1',path,pointer,expected};
  let digest;
  try {
    requireTracked(root,path);
    const file=sample(root,path);
    digest=file.digest;
    let value=JSON.parse(file.text), found=true;
    for(const key of parts) {
      if(!value||typeof value!=='object'||!Object.hasOwn(value,key)||Array.isArray(value)&&!/^(?:0|[1-9][0-9]*)$/.test(key)) {
        found=false;break;
      }
      value=value[key];
    }
    requireTracked(root,path);
    if(sample(root,path).identity!==file.identity)return {...evidence,digest,outcome:'unknown'};
    return {...evidence,digest,outcome:found&&expected===value?'pass':'fail'};
  } catch {
    return {...evidence,...(digest?{digest}:{}),outcome:'unknown'};
  }
}

export async function useProjectTool(root, action, args, control) {
  const controls = control.signal;
  controls.throwIfAborted();
  if (action === 'list') {
    only(args, ['path']);
    const { results, limited } = enumerate(root, args.path ?? '.');
    return { fact: { count: results.length, limited }, result: { paths: results, limited } };
  }
  if (action === 'search') {
    only(args, ['path','text']);
    if (!bounded(args.text, 160)) throw new Error('需要一个短的字面搜索词。');
    const { results, limited } = enumerate(root, args.path ?? '.');
    const matches = [];
    for (const path of results.slice(0,50)) {
      let file;
      try { file = sample(root,path); } catch { continue; }
      file.text.split('\n').some((line,i)=>{
        if (line.includes(args.text)) matches.push({ path, line: i+1, excerpt: line.slice(0,180) });
        return matches.length >= 20;
      });
      if (matches.length >= 20) break;
    }
    return { fact: { count: matches.length, limited: limited || results.length > 50 || matches.length >= 20 },
      result: { matches, limited: limited || results.length > 50 || matches.length >= 20 } };
  }
  if (action === 'read') {
    only(args, ['path','line']);
    const line = args.line ?? 1;
    if (!Number.isSafeInteger(line) || line < 1) throw new Error('起始行无效。');
    requireTracked(root,args.path);
    const file = sample(root,args.path);
    const lines = file.text.split('\n');
    const excerpt = lines.slice(line-1,line+79).join('\n').slice(0,6000);
    return { fact: { path: args.path, digest: file.digest, from: line }, result: { path: args.path, digest: file.digest, from: line, excerpt, totalLines: lines.length } };
  }
  if (action === 'edit') {
    only(args, ['path','digest','find','replace']);
    if (!/^[0-9a-f]{64}$/.test(args.digest ?? '') || !bounded(args.find,3000) ||
        !(args.replace === '' || bounded(args.replace,3000)) || args.find === args.replace)
      throw new Error('编辑必须指定刚读取的摘要、唯一原文及不同替换文本。');
    if(!control.allowWrite)throw new Error('本会话不允许编辑。');
    const beforeIndex=requireTracked(root,args.path);
    const before = sample(root,args.path);
    const index = before.text.indexOf(args.find);
    if (before.digest !== args.digest || index < 0 || before.text.indexOf(args.find,index+1) !== -1) throw new Error('摘要或唯一原文不匹配，未修改。');
    const after = before.text.slice(0,index) + args.replace + before.text.slice(index+args.find.length);
    if (Buffer.byteLength(after) > maxBytes) throw new Error('编辑后的文件超出大小限制。');
    if (!await control.confirm({ path: args.path, digest: before.digest, line: before.text.slice(0,index).split('\n').length, find: args.find, replace: args.replace }))
      return { fact: { path: args.path, outcome: 'denied' }, result: { outcome: 'denied' } };
    controls.throwIfAborted();
    if(requireTracked(root,args.path)!==beforeIndex)throw new Error('目标 Git 索引记录已变化，未修改。');
    const current = sample(root,args.path);
    if (current.identity !== before.identity || current.digest !== before.digest) throw new Error('文件在确认后发生变化，未修改。');
    control.beforeWrite({ path: args.path, before: before.digest, intended: hash(after) });
    const pending = join(dirname(current.target), '.darwin-edit-' + randomUUID());
    let staged = false;
    try {
      const fd = fs.openSync(pending,'wx',0o600);
      staged = true;
      try { fs.writeFileSync(fd,after); fs.fchmodSync(fd,Number(before.stat.mode & 0o777n)); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      control.beforeCommit?.();
      const directory=fs.openSync(dirname(current.target),fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
      try {
        // Both checks come after every trust/authorization callback: a
        // stable working-tree file may have lost or changed its index entry.
        if(requireTracked(root,args.path)!==beforeIndex)throw new Error('目标 Git 索引记录已变化，未完成提交。');
        const latest=sample(root,args.path);
        if(latest.identity!==before.identity||latest.digest!==before.digest||controls.aborted)
          throw new Error('文件发生变化，未完成提交。');
        fs.renameSync(pending,current.target);staged=false;
        // If this fails, the caller keeps its pending intent and never
        // reports a durable write or retries the rename automatically.
        fs.fsyncSync(directory);
        if(sample(root,args.path).digest!==hash(after))throw new Error('写入后无法确认文件内容。');
      } finally {fs.closeSync(directory);}
    } finally { if (staged) try { fs.unlinkSync(pending); } catch { /* do not mask original result */ } }
    return { fact: { path: args.path, outcome: 'applied', before: before.digest, after: hash(after) }, result: { outcome: 'applied', digest: hash(after) } };
  }
  if (action === 'check') {
    only(args, ['path']);
    if (typeof args.path !== 'string' || !/\.(?:mjs|cjs)$/.test(args.path)) throw new Error('本版只能验证 .mjs / .cjs 的语法。');
    requireTracked(root,args.path);
    const file = sample(root,args.path);
    const result = spawnSync(process.execPath, ['--check','--input-type='+(extname(args.path)==='.mjs'?'module':'commonjs')], {
      cwd:'/', env:{PATH:'/usr/bin:/bin', LANG:'C'}, shell:false, input:file.text, encoding:'utf8', timeout:3000, maxBuffer:16*1024,
    });
    const after = sample(root,args.path);
    const stable = after.identity === file.identity && after.digest === file.digest;
    const outcome = !stable || result.error ? 'unknown' : result.status===0 ? 'pass' : result.status===1 && /^SyntaxError:/m.test(result.stderr) ? 'fail' : 'unknown';
    const line = /^\[stdin\]:(\d+)(?:\r)?$/m.exec(result.stderr??'')?.[1];
    const fact = { path: args.path, profile: 'node-syntax/v1', digest: file.digest, outcome, ...(outcome==='fail' && line ? { line:Number(line) } : {}) };
    return { fact, result: fact };
  }
  throw new Error('动作没有授权。');
}
