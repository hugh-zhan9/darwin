import React,{useId} from 'react';
import {MermaidDiagram} from './mermaid-diagram.jsx';
import {marked} from 'marked';
import {larkMarkdown} from './lark-markdown.mjs';

function safeHref(value){
 if(typeof value!=='string')return null;
 if(value.startsWith('#'))return value;
 try { const url=new URL(value);return ['https:','http:'].includes(url.protocol)?url.href:null; } catch { return null; }
}
function tokens(rows=[],prefix){
 return rows.map((token,key)=>{
  const content=()=>token.tokens?tokens(token.tokens,prefix):token.text;
  switch(token.type){
   case 'space':return null;
   case 'larkMedia':return <p className="document-media-note" key={key}>{token.text}</p>;
   case 'heading':return React.createElement('h'+token.depth,{key},content());
   case 'paragraph':return <p key={key}>{content()}</p>;
   case 'text':case 'escape':return <React.Fragment key={key}>{content()}</React.Fragment>;
   case 'strong':return <strong key={key}>{content()}</strong>;
   case 'em':return <em key={key}>{content()}</em>;
   case 'del':return <del key={key}>{content()}</del>;
   case 'codespan':return <code key={key}>{token.text}</code>;
   case 'code':return token.lang?.trim().toLowerCase()==='mermaid'?<MermaidDiagram key={key} source={token.text}/>:<pre key={key}><code>{token.text}</code></pre>;
   case 'br':return <br key={key}/>;
   case 'hr':return <hr key={key}/>;
   case 'blockquote':return <blockquote key={key}>{content()}</blockquote>;
   case 'list':return React.createElement(token.ordered?'ol':'ul',{key,...(token.ordered?{start:token.start}:{})},token.items.map((item,i)=><li key={i}>{tokens(item.tokens,prefix)}</li>));
   case 'checkbox':return <input key={key} type="checkbox" checked={token.checked} disabled aria-label={token.checked?'已完成':'未完成'}/>;
   case 'table':return <div className="markdown-table" key={key}><table><thead><tr>{token.header.map((cell,i)=><th key={i} scope="col" style={{textAlign:cell.align??undefined}}>{tokens(cell.tokens,prefix)}</th>)}</tr></thead><tbody>{token.rows.map((row,i)=><tr key={i}>{row.map((cell,j)=><td key={j} style={{textAlign:cell.align??undefined}}>{tokens(cell.tokens,prefix)}</td>)}</tr>)}</tbody></table></div>;
   case 'html':{
    const opening=/^<a\s+id=["']([A-Za-z][\w.:-]{0,127})["']\s*>$/i;
    const complete=/^<a\s+id=["']([A-Za-z][\w.:-]{0,127})["']\s*>\s*<\/a>\s*$/i;
    const match=complete.exec(token.raw)??(rows[key+1]?.type==='html'&&/^<\/a>$/i.test(rows[key+1].raw)?opening.exec(token.raw):null);
    if(match)return <span key={key} id={prefix+match[1]}/>;
    if(/^<\/a>$/i.test(token.raw)&&rows[key-1]?.type==='html'&&opening.test(rows[key-1].raw))return null;
    return <React.Fragment key={key}>{token.raw}</React.Fragment>;
   }
   case 'link':case 'image':{
    const href=safeHref(token.href),label=token.type==='image'?`图片：${token.text||'查看原图'}`:content();
    if(href?.startsWith('#')){const target=prefix+href.slice(1);return <a key={key} href={'#'+target} onClick={event=>{event.preventDefault();document.getElementById(target)?.scrollIntoView({block:'start'});}}>{label}</a>;}
    return href?<a key={key} href={href} title={token.title??undefined} target="_blank" rel="noopener noreferrer">{label}</a>:<React.Fragment key={key}>{label}</React.Fragment>;
   }
   // Source HTML stays text; never inject generated or source HTML into the DOM.
   default:return <React.Fragment key={key}>{token.raw??token.text??''}</React.Fragment>;
  }
 });
}
export function Markdown({text='',format}){
 const prefix='markdown-'+useId().replace(/[^a-zA-Z0-9_-]/g,'_')+'-';
 return <div className="markdown">{tokens(format==='lark'?larkMarkdown.lexer(String(text)):marked.lexer(String(text),{gfm:true}),prefix)}</div>;
}
