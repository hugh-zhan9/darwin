import {lstatSync,openSync,readSync,fstatSync,closeSync,constants,realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {requireValue} from './errors.mjs';

const stableFile = (left,right) => ['dev','ino','mode','size','mtimeNs','ctimeNs'].every(key=>left[key]===right[key]);
export function stableFileIdentity(path){
 const link=lstatSync(path,{bigint:true}),resolved=realpathSync(path);
 requireValue(link.isFile()||link.isSymbolicLink(),'invalid_runner','入口或脚本不是文件。',400);
 const fd=openSync(resolved,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const before=fstatSync(fd,{bigint:true});
  requireValue(before.isFile()&&before.size<=BigInt(Number.MAX_SAFE_INTEGER),'invalid_runner','入口或脚本不是有效普通文件。',400);
  const digest=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024),size=Number(before.size);
  for(let offset=0;offset<size;){
   const count=readSync(fd,buffer,0,Math.min(buffer.length,size-offset),offset);
   requireValue(count>0,'integration_dependency_changed','核对期间入口或脚本已变化。');
   digest.update(buffer.subarray(0,count));offset+=count;
  }
  requireValue(stableFile(before,fstatSync(fd,{bigint:true}))&&stableFile(before,lstatSync(resolved,{bigint:true}))&&stableFile(link,lstatSync(path,{bigint:true}))&&realpathSync(path)===resolved,'integration_dependency_changed','核对期间入口或脚本已变化。');
  return {path,resolved,sha256:digest.digest('hex'),stat:Object.fromEntries(['dev','ino','mode','size','mtimeNs','ctimeNs'].map(key=>[key,String(before[key])]))};
 }finally{closeSync(fd);}
}
export function fileIdentity(path){const value=stableFileIdentity(path);return [value.path,value.resolved,value.sha256];}
