import {Marked} from 'marked';

// Code spans may cross lines; fenced code closes only on a delimiter-only line.
function codeEnd(source,index,marker){
 const lineStart=source.lastIndexOf('\n',index-1)+1;
 if(marker.length>=3&&/^ {0,3}$/.test(source.slice(lineStart,index))){
  const close=new RegExp('(?:^|\\n) {0,3}'+marker[0]+'{'+marker.length+',}[ \\t]*(?=\\n|$)','g');
  const lineEnd=source.indexOf('\n',index+marker.length);if(lineEnd<0)return source.length;
  close.lastIndex=lineEnd;const match=close.exec(source);return match?close.lastIndex:source.length;
 }
 if(marker[0]!=='`')return null;
 const runs=/`+/g;runs.lastIndex=index+marker.length;let match;
 while((match=runs.exec(source)))if(match[0].length===marker.length)return runs.lastIndex;
 return null;
}
function start(source){
 const parts=/`+|~{3,}|<(?:lark-table|quote-container|whiteboard|image)\b/gi;let match;
 while((match=parts.exec(source))){if(/^[`~]/.test(match[0])){parts.lastIndex=codeEnd(source,match.index,match[0])??parts.lastIndex;continue;}if(match.index===0||source[match.index-1]==='\n')return match.index;}
}
// Attributes are parsed only for structural meaning, never inserted into the DOM.
function block(source,name){
 const opening=new RegExp('^<'+name+'(?:\\s[^<>]*)?>','i').exec(source);if(!opening)return null;
 const tags=new RegExp('</?'+name+'(?:\\s[^<>]*)?>|`+|~{3,}','gi');tags.lastIndex=opening[0].length;
 let depth=1,match;while((match=tags.exec(source))){if(/^[`~]/.test(match[0])){tags.lastIndex=codeEnd(source,match.index,match[0])??tags.lastIndex;continue;}depth+=match[0].startsWith('</')?-1:1;if(!depth)return {raw:source.slice(0,tags.lastIndex),attributes:opening[0],body:source.slice(opening[0].length,match.index)};}
 return null;
}
function children(source,name){
 const rows=[];let remaining=source.trim();while(remaining){const row=block(remaining,name);if(!row)return null;rows.push(row);remaining=remaining.slice(row.raw.length).trim();}return rows;
}
export const larkMarkdown=new Marked({gfm:true,extensions:[{
 name:'larkDocument',level:'block',start,
 tokenizer(source){
  const nested=text=>{const depth=this.lexer.larkDepth??0;if(depth>=32)return [{type:'code',text,raw:text}];this.lexer.larkDepth=depth+1;try{return this.lexer.blockTokens(text);}finally{this.lexer.larkDepth=depth;}};
  const quote=block(source,'quote-container');
  if(quote)return {type:'blockquote',raw:quote.raw,tokens:nested(quote.body.trim())};
  const table=block(source,'lark-table');
  if(table){
   const rows=children(table.body,'lark-tr'),cells=rows?.map(row=>children(row.body,'lark-td'));
   if(!cells?.length||cells.some(row=>!row?.length))return;
   const parsed=cells.map(row=>row.map(cell=>({tokens:nested(cell.body.trim())})));
   const header=/\bheader-row\s*=\s*["']true["']/i.test(table.attributes)?parsed.shift():[];
   return {type:'table',raw:table.raw,header,rows:parsed};
  }
  const media=/^<(whiteboard|image)\b[^<>]*\/>/i.exec(source);
  if(media)return {type:'larkMedia',raw:media[0],text:media[1].toLowerCase()==='whiteboard'?'画板内容尚未读取，请打开原文查看。':'图片内容尚未读取，请打开原文查看。'};
 }
}]});
