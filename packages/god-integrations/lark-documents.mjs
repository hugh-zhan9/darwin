import {accessSync,constants,realpathSync} from 'node:fs';
import {delimiter,isAbsolute,join} from 'node:path';
import {sourceCli} from '../../src/sources/cli.mjs';
import {hash} from '../god-workflow/store.mjs';
const MAX_DOCUMENTS=6,MAX_CHARACTERS=120000,PAGE_CHARACTERS=48000,MAX_PAGES=6;
const cancelled=()=>Object.assign(new Error('文档读取已取消。'),{code:'cancelled',status:'cancelled',submitted:false});
export function canonicalDocumentURL(value){
 if(typeof value!=='string'||value.length>2048)return null;
 try{const u=new URL(value);if(u.protocol!=='https:'||u.username||u.password||u.port||!['feishu.cn','larksuite.com'].some(host=>u.hostname===host||u.hostname.endsWith('.'+host))||!/^\/(?:wiki|docx|doc)\/[A-Za-z0-9_-]{1,128}\/?$/.test(u.pathname))return null;return u.origin+u.pathname.replace(/\/$/,'');}catch{return null;}
}
export function linkedDocuments(context){
 const result=new Map();let count=0;
 for(const item of Array.isArray(context?.documents)?context.documents:[])for(const value of Array.isArray(item?.links)?item.links:[]){
  if(++count>100)break;if(typeof value!=='string')continue;const canonical=canonicalDocumentURL(value),key=canonical??value.slice(0,2048);
  if(result.has(key)){const row=result.get(key);if(row.labels.length<8&&!row.labels.includes(item.name))row.labels.push(String(item.name??'文档').slice(0,200));continue;}
  if(result.size>=MAX_DOCUMENTS){if(!result.has('limit'))result.set('limit',{url:'',labels:['其余文档'],status:'skipped',errorCode:'document_limit',error:'文档数量超过本次读取预算，尚未读取其余链接。'});continue;}
  result.set(key,{url:canonical??value.slice(0,2048),labels:[String(item.name??'文档').slice(0,200)],...(canonical?{}:{status:'unsupported',errorCode:'unsupported_link',error:'此链接不在飞书云文档只读接口支持范围内。'})});
 }
 return [...result.values()];
}
export const materialDigest=documents=>hash(documents.map(d=>({url:d.url,title:d.title??'',status:d.status,digest:d.digest??null,totalLength:d.totalLength??null,errorCode:d.errorCode??null})));
export class LarkDocuments{
 constructor({bin,env=process.env,cli=sourceCli,now=Date.now}={}){Object.assign(this,{bin,env,cli,now});}
 executable(){
  if(this.bin){if(!isAbsolute(this.bin))throw Object.assign(new Error('飞书CLI路径无效。'),{code:'cli_missing'});accessSync(this.bin,constants.X_OK);return this.bin;}
  for(const dir of(this.env.PATH??'').split(delimiter).filter(isAbsolute))try{const bin=realpathSync(join(dir,'lark-cli'));accessSync(bin,constants.X_OK);return bin;}catch{}
  throw Object.assign(new Error('未找到本机 lark-cli。'),{code:'cli_missing'});
 }
 async read(context,{signal}={}){
  const references=linkedDocuments(context),out=[];let remaining=MAX_CHARACTERS,pages=0;
  const env=Object.fromEntries(Object.entries(this.env).filter(([key])=>['HOME','PATH','TMPDIR','TMP','TEMP','LANG','LC_ALL','HTTPS_PROXY','HTTP_PROXY','ALL_PROXY','NO_PROXY'].includes(key)||key.startsWith('LARK_')));
  for(const ref of references){
   if(signal?.aborted)throw cancelled();if(ref.status){out.push({...ref,observedAt:this.now()});continue;}
   if(!remaining||pages>=MAX_PAGES){out.push({...ref,status:'skipped',errorCode:'read_budget',error:'本次正文读取预算已用尽，此文档尚未读取。',observedAt:this.now()});continue;}
   const parts=[];let offset=0,total=null,docId=null,title='',complete=false;
   try{
    const bin=this.executable();
    while(remaining>0&&pages<MAX_PAGES){
     if(signal?.aborted)throw cancelled();const limit=Math.min(PAGE_CHARACTERS,remaining);pages++;
     const value=await this.cli(bin,['docs','+fetch','--doc',ref.url,'--as','user','--format','json','--offset',String(offset),'--limit',String(limit)],{env,signal,maxBytes:1024*1024});
     if(signal?.aborted)throw cancelled();const data=value?.data;
     if(value?.ok!==true||value.identity!=='user'||!data||typeof data.markdown!=='string'||typeof data.doc_id!=='string'||!data.doc_id||!Number.isSafeInteger(data.offset)||data.offset!==offset||!Number.isSafeInteger(data.total_length)||data.total_length<offset)throw Object.assign(new Error('飞书CLI未返回可核实的用户文档正文。'),{code:'invalid_response'});
     if(docId!==null&&(docId!==data.doc_id||total!==data.total_length))throw Object.assign(new Error('分页期间文档信息变化。'),{code:'document_changed'});
     docId=data.doc_id;total=data.total_length;title=typeof data.title==='string'?data.title.slice(0,500):'';
     const characters=Array.from(data.markdown);if(characters.length>limit||offset+characters.length>total||(!characters.length&&offset<total))throw Object.assign(new Error('分页长度未确认。'),{code:'invalid_page'});
     parts.push(data.markdown);offset+=characters.length;remaining-=characters.length;
     if(offset===total){complete=true;break;}
    }
    const markdown=parts.join('');out.push({...ref,title,markdown,status:complete?'read':'partial',...(complete?{}:{errorCode:'read_budget',error:'正文未完整读取，不能把当前片段当作完整PRD。'}),observedAt:this.now(),hasMediaReferences:/<(?:image|file|whiteboard)\b/.test(markdown),digest:hash(markdown),totalLength:total,readLength:offset});
   }catch(error){if(signal?.aborted||error.code==='cancelled')throw cancelled();out.push({...ref,status:'failed',errorCode:error.code??'read_failed',error:error.code==='cli_missing'?'本机未找到 lark-cli，未读取正文。':error.code==='document_changed'?'文档分页期间发生变化，未采用混合正文。':'本机飞书CLI未完成文档读取，尚未取得可核实正文。',observedAt:this.now()});}
  }
  return out;
 }
}
