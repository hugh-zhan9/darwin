import {readSync,closeSync,fstatSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {openMetadata,unchanged} from './history-metadata.mjs';
import {readAgyHistoryPage,readAgyHistoryFragment} from './agy-history.mjs';
import {requireValue,WorkbenchError} from '../../packages/god-core/errors.mjs';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
// Selected record only. Byte ranges are stable in one observed file version.
export function readHistoryPage(record,{offset=0,end,maxBytes=256*1024}={}){
 if(record?.backend==='agy'||record?.instance?.backend==='agy')return readAgyHistoryPage(record,{offset,end,maxBytes});
 let opened;try{opened=openMetadata(record.root,record.path);}catch{throw new WorkbenchError('history_changed','原历史文件身份已变化。');}
 const {fd,before}=opened;try{
  const version=hash([before.dev,before.ino,before.size,before.mtimeMs,before.ctimeMs]);requireValue(version===record.fileVersion,'history_changed','历史正文已变化，请重新选择。');
  end??=before.size;requireValue(Number.isSafeInteger(offset)&&Number.isSafeInteger(end)&&offset>=0&&end>=offset&&end<=before.size,'invalid_request','正文范围无效。',400);
  const length=Math.min(end-offset,maxBytes),bytes=Buffer.alloc(length),n=length?readSync(fd,bytes,0,length,offset):0;
  requireValue(n===length,'history_changed','历史正文读取期间变化。');
  let consumed=length;if(offset+length<end){const newline=bytes.lastIndexOf(10);if(newline<0){unchanged(record.root,record.path,opened.binding);return {bodyVersion:version,messages:[],coverage:{state:'partial',reason:'record_too_large',start:offset,end:offset,totalBytes:before.size},nextOffset:null};}consumed=newline+1;}
  const messages=[];let position=offset,invalid=false,outputBytes=2;
  let decoded;try{decoded=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,consumed));}catch{unchanged(record.root,record.path,opened.binding);return {bodyVersion:version,messages:[],coverage:{state:'partial',reason:'invalid_encoding',start:offset,end:offset,totalBytes:before.size},nextOffset:null};}
  for(const line of decoded.split('\n')){const size=Buffer.byteLength(line)+1;if(line.trim()){try{const row=JSON.parse(line),p=row.message??row.payload??row;const role=p.role??(['user','assistant','system'].includes(row.type)?row.type:'event'),type=row.type??p.type??'unknown';
    const content=p.content??p.message??p.text??(type==='compaction'?p.summary:undefined)??p;
    if(content!==undefined){const message={role,type,text:typeof content==='string'?content:JSON.stringify(content),sourceRef:'byte:'+position},bytes=Buffer.byteLength(JSON.stringify(message))+1;if(outputBytes+bytes>240*1024){consumed=position-offset;break;}messages.push(message);outputBytes+=bytes;}
   }catch{invalid=true;}}
   position+=size;
  }
  unchanged(record.root,record.path,opened.binding);const after=fstatSync(fd);requireValue(hash([after.dev,after.ino,after.size,after.mtimeMs,after.ctimeMs])===version,'history_changed','历史正文读取期间变化。');
  return {bodyVersion:version,messages,coverage:{state:invalid||offset+consumed<before.size?'partial':'complete',reason:!consumed&&length?'record_too_large':invalid?'invalid_record':offset+consumed<before.size?'paged':null,start:offset,end:offset+consumed,totalBytes:before.size},nextOffset:consumed&&offset+consumed<end?offset+consumed:null};
 }finally{closeSync(fd);}
}
export function readHistoryFragment(record,{start,end}){
 if(record?.backend==='agy'||record?.instance?.backend==='agy')return readAgyHistoryFragment(record,{start,end});
 requireValue(Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&start>=0&&end>start&&end-start<=32*1024,'invalid_request','片段须为不超过32KiB的准确字节范围。',400);
 let opened;try{opened=openMetadata(record.root,record.path);}catch{throw new WorkbenchError('history_changed','原历史文件身份已变化。');}const {fd,before}=opened;try{const version=hash([before.dev,before.ino,before.size,before.mtimeMs,before.ctimeMs]);requireValue(version===record.fileVersion&&end<=before.size,'history_changed','正文版本或范围已变化。');const bytes=Buffer.alloc(end-start);requireValue(readSync(fd,bytes,0,bytes.length,start)===bytes.length,'history_changed','正文读取期间变化。');let text;try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw new WorkbenchError('invalid_request','片段边界须位于完整UTF-8字符之间。',400);}unchanged(record.root,record.path,opened.binding);return {bodyVersion:version,messages:[{role:'unknown',type:'selected_fragment',text,sourceRef:`byte:${start}-${end}`}],coverage:{state:'partial',reason:'selected_fragment',start,end,totalBytes:before.size},nextCursor:null};}finally{closeSync(fd);}
}
