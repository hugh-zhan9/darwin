import { createHash, randomUUID } from 'node:crypto';
import { constants, mkdirSync, lstatSync, realpathSync, readFileSync, writeFileSync, renameSync, unlinkSync, openSync, closeSync, fsyncSync, chmodSync, fstatSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { requireValue } from '../../god-core/errors.mjs';
import { workspaceSnapshot, workspaceChanges, validateWorkspaceText } from '../../../src/workspace.mjs';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const identity = file => file?.kind === 'file' ? { kind: 'file', hash: file.hash, mode: file.mode } : file && file.kind !== 'missing' ? { kind: file.kind, hash: file.hash, mode: file.mode } : null;
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const snapshotIdentity = snapshot => snapshot.files.filter(f => f.kind !== 'missing').map(f => ({ path: f.path, ...identity(f) })).sort((a,b) => a.path.localeCompare(b.path));
export function safePath(root, path, createParents = false, beforeWrite) {
  requireValue(realpathSync(root) === root && typeof path === 'string' && !isAbsolute(path) && !path.includes('\\') && !path.includes('\0') && path.split('/').every(p => p && p !== '.' && p !== '..' && p.toLowerCase() !== '.git'), 'invalid_workspace', '文件路径无效。');
  let parent = root;
  for (const part of path.split('/').slice(0,-1)) {
    parent = join(parent,part);
    try { const stat=lstatSync(parent); requireValue(stat.isDirectory()&&!stat.isSymbolicLink()&&realpathSync(parent)===parent, 'workspace_changed', '文件祖先路径已改变。'); }
    catch(error) { if(error.code!=='ENOENT')throw error; if(createParents){beforeWrite?.();mkdirSync(parent,{mode:0o700});} }
  }
  return join(root,path);
}
function checkedRead(path, limit) {
  const before=lstatSync(path),fields=['dev','ino','size','mode','mtimeMs','ctimeMs'];
  requireValue(before.isFile()&&!before.isSymbolicLink()&&before.size<=limit&&realpathSync(path)===path,'evidence_changed','读取文件身份无效。');
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{const opened=fstatSync(fd);requireValue(fields.every(k=>before[k]===opened[k]),'evidence_changed','文件打开期间身份变化。');const bytes=readFileSync(fd),after=fstatSync(fd),current=lstatSync(path);requireValue(bytes.length===before.size&&fields.every(k=>before[k]===after[k]&&after[k]===current[k])&&realpathSync(path)===path,'evidence_changed','文件读取期间变化。');return{bytes,mode:before.mode&0o777};}finally{closeSync(fd);}
}
export class RoomFiles {
  constructor(config) { this.config=config; }
  get root() { const root=join(realpathSync(this.config.stateDir),'room-content'); mkdirSync(root,{recursive:true,mode:0o700}); requireValue(realpathSync(root)===root,'evidence_changed','内容目录不能是链接。'); return root; }
  put(bytes) {
    const id=digest(bytes),path=join(this.root,id);
    try { const old=this.read(id); requireValue(old.equals(bytes),'evidence_changed','内容摘要冲突。'); return id; } catch(e) { if(e.code!=='ENOENT')throw e; }
    const temp=join(this.root,'.'+randomUUID());
    try { writeFileSync(temp,bytes,{flag:'wx',mode:0o600}); requireValue(digest(readFileSync(temp))===id,'evidence_changed','临时内容校验失败。'); const fd=openSync(temp,constants.O_RDONLY);try{fsyncSync(fd);}finally{closeSync(fd);} renameSync(temp,path); }
    finally { try{unlinkSync(temp);}catch(e){if(e.code!=='ENOENT')throw e;} }
    return id;
  }
  read(id) {
    requireValue(/^[a-f0-9]{64}$/.test(id),'evidence_changed','内容引用无效。');const {bytes}=checkedRead(join(this.root,id),40*1024*1024);requireValue(digest(bytes)===id,'evidence_changed','内容哈希已变化。');return bytes;
  }
  save(snapshot) { const files=snapshot.files.map(({bytes,...file})=>{if(bytes!==undefined){const raw=Buffer.from(bytes,'base64');validateWorkspaceText(raw,file.hash);return {...file,blob:this.put(raw)};}return file;});return this.put(Buffer.from(JSON.stringify({...snapshot,files}))); }
  load(ref) { return JSON.parse(this.read(ref)); }
  capture(path) { return this.save(workspaceSnapshot(path,{includeBytes:true})); }
  changes(before,after) {
    const diff=JSON.parse(workspaceChanges(before,after));
    return diff.changes.filter(c=>c.before||c.after).map(c=>{
      const old=before.files.find(f=>f.path===c.path),next=after.files.find(f=>f.path===c.path);
      for(const f of [old,next].filter(f=>f?.kind==='file')){requireValue(f.blob===f.hash,'evidence_changed','缺少完整原始字节。');validateWorkspaceText(this.read(f.blob),f.hash);}
      return {path:c.path,before:identity(old),after:identity(next),beforeBlob:old?.kind==='file'?old.blob:null,afterBlob:next?.kind==='file'?next.blob:null};
    });
  }
  current(root,path) {
    const file=safePath(root,path);let stat;try{stat=lstatSync(file);}catch(e){if(e.code==='ENOENT')return null;throw e;}
    requireValue(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=1024*1024&&realpathSync(file)===file,'workspace_changed','目标文件类型或大小已改变。');
    const {bytes,mode}=checkedRead(file,1024*1024);return {kind:'file',hash:digest(bytes),mode};
  }
  apply(root,change,beforeWrite) {
    const current=this.current(root,change.path);
    if(same(current,change.after))return;
    requireValue(same(current,change.before),'workspace_changed','目标含第三种内容，保留现场。');
    const path=safePath(root,change.path,!!change.after,beforeWrite);
    if(!change.after){beforeWrite?.();unlinkSync(path);return;}
    const bytes=this.read(change.afterBlob);validateWorkspaceText(bytes,change.after.hash);
    // Both managed worktrees and content storage live below stateDir. Keep the
    // replacement outside Git's file listing so a crash before rename does not
    // invent an unrelated workspace change. A different mount fails closed.
    const temp=join(this.root,'.apply-'+randomUUID());
    try{writeFileSync(temp,bytes,{flag:'wx',mode:0o600});chmodSync(temp,change.after.mode);const fd=openSync(temp,constants.O_RDONLY);try{fsyncSync(fd);}finally{closeSync(fd);}
      requireValue(same(this.current(root,change.path),change.before),'workspace_changed','替换前文件已变化。');beforeWrite?.();renameSync(temp,path);
    }finally{try{unlinkSync(temp);}catch(e){if(e.code!=='ENOENT')throw e;}}
  }
}
