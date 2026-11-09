import React from 'react';
import {marked} from 'marked';

function safeHref(value){
 if(typeof value!=='string')return null;
 if(value.startsWith('#'))return value;
 try { const url=new URL(value);return ['https:','http:'].includes(url.protocol)?url.href:null; } catch { return null; }
}
function tokens(rows=[]){
 return rows.map((token,key)=>{
  const content=()=>token.tokens?tokens(token.tokens):token.text;
  switch(token.type){
   case 'space':return null;
   case 'heading':return React.createElement('h'+token.depth,{key},content());
   case 'paragraph':return <p key={key}>{content()}</p>;
   case 'text':case 'escape':return <React.Fragment key={key}>{content()}</React.Fragment>;
   case 'strong':return <strong key={key}>{content()}</strong>;
   case 'em':return <em key={key}>{content()}</em>;
   case 'del':return <del key={key}>{content()}</del>;
   case 'codespan':return <code key={key}>{token.text}</code>;
   case 'code':return <pre key={key}><code>{token.text}</code></pre>;
   case 'br':return <br key={key}/>;
   case 'hr':return <hr key={key}/>;
   case 'blockquote':return <blockquote key={key}>{content()}</blockquote>;
   case 'list':return React.createElement(token.ordered?'ol':'ul',{key,...(token.ordered?{start:token.start}:{})},token.items.map((item,i)=><li key={i}>{tokens(item.tokens)}</li>));
   case 'checkbox':return <input key={key} type="checkbox" checked={token.checked} disabled aria-label={token.checked?'已完成':'未完成'}/>;
   case 'table':return <div className="markdown-table" key={key}><table><thead><tr>{token.header.map((cell,i)=><th key={i} scope="col" style={{textAlign:cell.align??undefined}}>{tokens(cell.tokens)}</th>)}</tr></thead><tbody>{token.rows.map((row,i)=><tr key={i}>{row.map((cell,j)=><td key={j} style={{textAlign:cell.align??undefined}}>{tokens(cell.tokens)}</td>)}</tr>)}</tbody></table></div>;
   case 'link':case 'image':{
    const href=safeHref(token.href),label=token.type==='image'?`图片：${token.text||'查看原图'}`:content();
    return href?<a key={key} href={href} title={token.title??undefined} target="_blank" rel="noopener noreferrer">{label}</a>:<React.Fragment key={key}>{label}</React.Fragment>;
   }
   // Source HTML stays text; never inject generated or source HTML into the DOM.
   default:return <React.Fragment key={key}>{token.raw??token.text??''}</React.Fragment>;
  }
 });
}
export function Markdown({text=''}){
 return <div className="markdown">{tokens(marked.lexer(String(text),{gfm:true}))}</div>;
}
