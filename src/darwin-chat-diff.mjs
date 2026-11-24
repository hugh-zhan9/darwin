import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';

const maxEntries=2500, maxBytes=4*1024*1024, maxFile=64*1024, maxShown=60;
const hidden=/^(?:node_modules|dist|build|vendor|credentials?|secrets?|config\.json|auth\.json|id_(?:rsa|dsa|ecdsa|ed25519)|private[_-]?key)(?:$|[.])/i;
const keyLike=/\.(?:env|pem|key|p12|pfx|sqlite|db)$/i;
const safePath=path=>path.length<=240&&path.split('/').every(part=>
  /^[\p{L}\p{N}_][\p{L}\p{N} _.-]{0,99}$/u.test(part)&&!hidden.test(part)&&!keyLike.test(part));
const stamp=st=>[st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs,st.mode].join(':');
function gitBytes(root,args,limit=maxBytes){
  const r=spawnSync('/usr/bin/git',['--no-pager','--no-optional-locks','--literal-pathspecs','-C',root,
    '-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null',...args],{
    shell:false,timeout:3000,maxBuffer:limit,
    env:{PATH:'/usr/bin:/bin',LANG:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
      GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:'',GIT_TERMINAL_PROMPT:'0'},
  });
  if(r.status!==0||r.error)throw new Error('Could not safely read Git changes.');
  return r.stdout;
}
function git(root,args){
  return new TextDecoder('utf-8',{fatal:true}).decode(gitBytes(root,args)).split('\0').filter(Boolean);
}
function blob(root,oid){
  if(/^0+$/.test(oid))return Buffer.alloc(0);
  if(!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid))return null;
  try{
    const size=Number(gitBytes(root,['cat-file','-s',oid],1024).toString());
    if(!Number.isSafeInteger(size)||size<0||size>maxFile)return null;
    const data=gitBytes(root,['cat-file','blob',oid],maxFile+1);
    return data.length===size?data:null;
  }catch{return null;}
}
function regularPath(root,path){
  let full=root;
  const parts=path.split('/');
  for(let i=0;i<parts.length;i++){
    full=join(full,parts[i]);
    const st=fs.lstatSync(full,{bigint:true});
    if(fs.realpathSync(full)!==full || (i<parts.length-1 ? !st.isDirectory() : !st.isFile() || st.nlink!==1n))
      throw new Error('unsafe path');
  }
  return full;
}
function compare(root,path,mode,oid,budget){
  let fd;
  try{
    const full=regularPath(root,path);
    fd=fs.openSync(full,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const st=fs.fstatSync(fd,{bigint:true});
    if(!st.isFile()||st.nlink!==1n||st.size>BigInt(maxFile)||st.size>BigInt(budget.left))return {status:'?'};
    const bytes=Buffer.alloc(Number(st.size)+1);
    budget.left-=Number(st.size);
    let n=0;
    while(n<bytes.length){
      const taken=fs.readSync(fd,bytes,n,bytes.length-n,n);
      if(!taken)break;
      n+=taken;
    }
    if(n!==Number(st.size)||stamp(st)!==stamp(fs.fstatSync(fd,{bigint:true}))||
      stamp(st)!==stamp(fs.lstatSync(regularPath(root,path),{bigint:true})))return {status:'?'};
    const actual=createHash(oid.length===64?'sha256':'sha1').update('blob '+n+'\0').update(bytes.subarray(0,n)).digest('hex');
    return {status:actual!==oid||Boolean(st.mode&0o100n)!==(mode==='100755')?'M':'',data:bytes.subarray(0,n)};
  }catch(e){return fd===undefined&&e.code==='ENOENT'?{status:'D',data:Buffer.alloc(0)}:{status:'?'};}
  finally{if(fd!==undefined)fs.closeSync(fd);}
}
const maxPatchFiles=8, maxPatchChars=9000, maxPatchLines=200;
function textLines(bytes){
  if(!bytes)return null;
  try{
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
    if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text))return null;
    const lines=text.match(/[^\n]*\n|[^\n]+$/g)??[];
    return lines.length<=maxPatchLines?lines:null;
  }catch{return null;}
}
function patchLines(before,after){
  if(!before||!after)return null;
  const width=after.length+1, matrix=new Uint16Array((before.length+1)*width);
  for(let i=before.length-1;i>=0;i--)for(let j=after.length-1;j>=0;j--)
    matrix[i*width+j]=before[i]===after[j]?1+matrix[(i+1)*width+j+1]:Math.max(matrix[(i+1)*width+j],matrix[i*width+j+1]);
  const changes=[];
  const add=(op,line,n)=>{
    const terminated=line.endsWith('\n');
    const visible=line.slice(0,terminated?-1:undefined).replace(/[\r\p{Cf}]/gu,c=>'\\u{'+c.codePointAt(0).toString(16)+'}');
    changes.push(op+n+' '+visible+(!terminated?' ⟪No newline at end of file⟫':''));
  };
  for(let i=0,j=0;i<before.length||j<after.length;){
    if(i<before.length&&j<after.length&&before[i]===after[j]){i++;j++;continue;}
    if(i<before.length&&(j===after.length||matrix[(i+1)*width+j]>=matrix[i*width+j+1])){add('-',before[i],i+1);i++;}
    else{add('+',after[j],j+1);j++;}
  }
  return changes;
}
function preview(root,rows,budget){
  const output=[];
  for(const [status,path,before,after] of rows){
    if(budget.files>=maxPatchFiles||budget.chars<=0){output.push('… Text preview limit reached; see the file summary for the rest.');break;}
    budget.files++;
    const original=textLines(blob(root,before));
    const next=textLines(typeof after==='string'?blob(root,after):after);
    const lines=patchLines(original,next);
    if(lines===null){output.push(status+' '+path+' (binary, non-text, or over size limit; no preview)');continue;}
    if(!lines.length)continue;
    const heading='--- '+path+' (- old line / + new line)';
    budget.chars-=heading.length+1;
    output.push(heading);
    for(const line of lines){
      if(line.length+1>budget.chars){output.push('… Text preview limit reached.');budget.chars=0;break;}
      budget.chars-=line.length+1;output.push(line);
    }
  }
  return output.length?'\n'+output.join('\n'):'';
}
function section(title,rows,hiddenCount,limited){
  const summary=rows.slice(0,maxShown).map(([status,path])=>status+' '+path);
  if(rows.length>maxShown)summary.push('… '+(rows.length-maxShown)+' more entries not shown');
  if(hiddenCount)summary.push('… '+hiddenCount+' entries omitted for path, type, or read limits');
  if(limited)summary.push('… Only a limited number of entries were checked.');
  if(!summary.length)summary.push('No changes');
  return title+'：\n'+summary.join('\n');
}

export function inspectDarwinDiff(root){
  if(git(root,['rev-parse','--show-toplevel'])[0]?.trimEnd()!==root)
    throw new Error('Project must be the Git worktree root.');
  // Index vs HEAD never needs to read or transform worktree contents.
  const stagedRaw=git(root,['diff','--cached','--raw','--no-abbrev','-z','--no-renames','--no-ext-diff','--no-textconv',
    '--ignore-submodules=all','--']);
  const index=git(root,['ls-files','--stage','-z','--']);
  const staged=[],unstaged=[],budget={left:maxBytes};
  let hiddenStaged=0,hiddenIndex=0,unknown=0;
  for(let i=0;i<Math.min(stagedRaw.length,maxEntries*2);i+=2){
    const [raw,path]=stagedRaw.slice(i,i+2);
    const match=/^:(000000|100644|100755) (000000|100644|100755) ([a-f0-9]+) ([a-f0-9]+) ([ADMTUXB])$/.exec(raw);
    if(!match||!path||!safePath(path)){hiddenStaged++;continue;}
    staged.push([match[5],path,match[3],match[4]]);
  }
  for(const row of index.slice(0,maxEntries)){
    const match=/^(100(?:644|755)) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t(.+)$/u.exec(row);
    if(!match||!safePath(match[3])){hiddenIndex++;continue;}
    const {status,data}=compare(root,match[3],match[1],match[2],budget);
    if(status==='?'){unknown++;continue;}
    if(status)unstaged.push([status,match[3],match[2],data]);
  }
  const patchBudget={files:0,chars:maxPatchChars};
  return 'Git changes for this project (not only Darwin changes). Text stays local; untracked files are excluded.\n'+
    section('Staged (against HEAD)',staged,hiddenStaged,stagedRaw.length>maxEntries*2)+preview(root,staged,patchBudget)+'\n'+
    section('Unstaged (raw files against the index; no Git filters)',unstaged,hiddenIndex+unknown,index.length>maxEntries)+preview(root,unstaged,patchBudget);
}
