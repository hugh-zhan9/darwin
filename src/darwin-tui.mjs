// Darwin's terminal presentation only. No filesystem, model, or permission actions.
import { homedir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { DEFAULT_LANGUAGE, DEFAULT_STATUS_LINE_ITEMS, normalizeLanguage, uiText } from './darwin-i18n.mjs';

const CSI='\x1b[';
const resetStyle=CSI+'0m';
const lightStyle={accent:'1;38;5;62m',heading:'1;38;5;25m',added:'38;5;28m',danger:'38;5;160m',
  warn:'38;5;130m',activity:'38;5;31m',muted:'38;5;243m',rule:'38;5;250m',code:'38;5;24m',
  link:'4;38;5;25m',quote:'38;5;242m',table:'38;5;247m',user:'48;5;254;38;5;234m'};
const darkStyle={accent:'1;38;5;111m',heading:'1;38;5;117m',added:'38;5;78m',danger:'38;5;203m',
  warn:'38;5;214m',activity:'38;5;81m',muted:'38;5;245m',rule:'38;5;239m',code:'38;5;152m',
  link:'4;38;5;117m',quote:'38;5;248m',table:'38;5;240m',user:'48;5;237;38;5;255m'};
const START=CSI+'?7l'+CSI+'?2004h';
const STOP=CSI+'?2004l'+CSI+'?7h'+CSI+'?25h';
const SYNC_START=CSI+'?2026h', SYNC_END=CSI+'?2026l';
const pasteStart=CSI+'200~',pasteEnd=CSI+'201~';
const spinner='⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏', spinnerMs=80;
const spinnerAt=ms=>spinner[Math.floor(ms/spinnerMs)%spinner.length];
const displayLimit=65_536;
const unsafe=/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\u200e-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu;
const grapheme=new Intl.Segmenter(undefined,{granularity:'grapheme'});
const clusters=text=>[...grapheme.segment(text)].map(x=>x.segment);
const scrub=text=>String(text??'').replace(/\r\n?/g,'\n').replaceAll('\t','    ').replace(unsafe,'�');
const line=text=>scrub(text).replaceAll('\n',' ');
const width=unit=>{
  if(/^\p{Mark}+$/u.test(unit))return 0;
  const cp=unit.codePointAt(0);
  return /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(unit)||cp>=0x1100&&(
    cp<=0x115f||cp===0x2329||cp===0x232a||cp>=0x2e80&&cp<=0xa4cf||cp>=0xac00&&cp<=0xd7a3||
    cp>=0xf900&&cp<=0xfaff||cp>=0xfe10&&cp<=0xfe6f||cp>=0xff00&&cp<=0xff60||cp>=0xffe0&&cp<=0xffe6||
    cp>=0x20000&&cp<=0x3fffd)?2:1;
};
const cells=text=>clusters(text).reduce((total,u)=>total+width(u),0);
function clip(text,limit){
  let out='',used=0;
  for(const unit of clusters(text)){
    const count=width(unit);
    if(count+used>limit)break;
    used+=count;out+=unit;
  }
  return out;
}
function wrap(text,limit){
  return text.split('\n').flatMap(part=>{
    const rows=[''];let used=0;
    for(const unit of clusters(part)){
      const n=width(unit);
      if(used&&used+n>limit){rows.push('');used=0;}
      rows[rows.length-1]+=unit;used+=n;
    }
    return rows;
  });
}

export function canUseDarwinTui({input=process.stdin,output=process.stdout,env=process.env}={}){
  return input.isTTY===true&&output.isTTY===true&&typeof input.setRawMode==='function'&&
    typeof env.TERM==='string'&&env.TERM.length>0&&!['dumb','unknown'].includes(env.TERM.toLowerCase())&&output.columns>=48&&output.rows>=12;
}

const toneLabel={user:'❯ ',assistant:'◆ ',approval:'Approval  '};
const slashToken=/^(❯ )(\/skill\s+[\w.-]+|\/[\w.-]+)(?=$|\s)/;
const wrappedCache=new WeakMap();
const diffTone=text=>/^(?:\+\+\+|---|@@)/.test(text)?'heading':text.startsWith('+')?'added':text.startsWith('-')?'danger':'plain';
const inlineMdRe=/`([^`\n]+)`|\[([^\]\n]+)\]\(((?:https?:\/\/|file:\/\/|\/|\.\.?\/|[A-Za-z0-9_.-]+\/)[^)\s]+)\)|(?<![\\*])\*\*(?!\*)(.+?)(?<![\\*])\*\*(?!\*)|~~(?!~)(.+?)~~/gu;
const isTableSep=text=>/^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(text);
const splitTableRow=text=>text.trim().replace(/^\|/,'').replace(/\|$/,'').split(/(?<!\\)\|/).map(cell=>cell.trim().replace(/\\\|/g,'|'));

function parseInlineMarkdown(text){
  const spans=[];
  let last=0;
  for(const match of text.matchAll(inlineMdRe)){
    if(match.index>last)spans.push({text:text.slice(last,match.index),kind:'plain'});
    if(match[1]!==undefined)spans.push({text:match[1],kind:'code'});
    else if(match[2]!==undefined)spans.push({text:match[2].replace(/^`([^`]+)`$/,'$1'),kind:'link'});
    else if(match[4]!==undefined){
      let pos=0;
      for(const inner of match[4].matchAll(/`([^`\n]+)`/g)){
        if(inner.index>pos)spans.push({text:match[4].slice(pos,inner.index),kind:'bold'});
        spans.push({text:inner[1],kind:'code'});
        pos=inner.index+inner[0].length;
      }
      if(pos<match[4].length)spans.push({text:match[4].slice(pos),kind:'bold'});
    }else if(match[5]!==undefined)spans.push({text:match[5],kind:'strike'});
    last=match.index+match[0].length;
  }
  if(last<text.length)spans.push({text:text.slice(last),kind:'plain'});
  return spans.length?spans:[{text:'',kind:'plain'}];
}

function wrapSpans(spans,firstLimit,contLimit=firstLimit){
  const lines=[[]];
  let used=0, limit=Math.max(1,firstLimit);
  const push=(text,kind)=>{
    const cur=lines[lines.length-1];
    if(cur.length&&cur.at(-1).kind===kind)cur.at(-1).text+=text;
    else cur.push({text,kind});
  };
  for(const {text,kind} of spans){
    for(const unit of clusters(text)){
      const n=width(unit);
      if(used&&used+n>limit){lines.push([]);used=0;limit=Math.max(1,contLimit);}
      push(unit,kind);
      used+=n;
    }
  }
  return lines;
}

function spansPlain(spans){return spans.map(s=>s.text).join('');}

function pushSpanRows(rows,{prefix,columns,firstLead='',contLead='',leadKind='plain',spans,baseStyle='plain',width}){
  const firstBudget=Math.max(1,width-columns-cells(firstLead));
  const contBudget=Math.max(1,width-columns-cells(contLead));
  for(const [lineIndex,lineSpans] of wrapSpans(spans,firstBudget,contBudget).entries()){
    const outer=rows.length?' '.repeat(columns):prefix;
    const lead=lineIndex===0?firstLead:contLead;
    const rowSpans=[];
    if(outer)rowSpans.push({text:outer,kind:baseStyle==='heading'?'heading':'outer'});
    if(lead)rowSpans.push({text:lead,kind:leadKind});
    for(const seg of lineSpans)rowSpans.push(seg);
    rows.push([spansPlain(rowSpans),baseStyle,undefined,undefined,rowSpans]);
  }
}

function pushTableRows(rows,{headerCells,bodyRows,prefix,columns,width}){
  const colCount=Math.max(headerCells.length,...bodyRows.map(r=>r.length));
  if(colCount<1)return;
  const parseRow=cellsRow=>Array.from({length:colCount},(_,c)=>{
    const spans=parseInlineMarkdown(cellsRow[c]??'');
    return {spans,plain:spansPlain(spans)};
  });
  const header=parseRow(headerCells);
  const body=bodyRows.map(parseRow);
  const all=[header,...body];
  const colWidths=Array.from({length:colCount},(_,c)=>Math.max(2,...all.map(r=>cells(r[c].plain))));
  const avail=Math.max(colCount*2,width-columns-(3*colCount+1));
  let total=colWidths.reduce((a,b)=>a+b,0);
  while(total>avail){
    let widest=0;
    for(let c=1;c<colCount;c++)if(colWidths[c]>colWidths[widest])widest=c;
    if(colWidths[widest]<=2)break;
    colWidths[widest]--;total--;
  }
  const makeBorder=(left,mid,right)=>{
    const outer=rows.length?' '.repeat(columns):prefix;
    const lineText=left+colWidths.map(w=>'─'.repeat(w+2)).join(mid)+right;
    rows.push([outer+lineText,'table',undefined,undefined,[
      ...(outer?[{text:outer,kind:'plain'}]:[]),
      {text:lineText,kind:'table'},
    ]]);
  };
  const renderDataRow=(rowCells,isHeader)=>{
    const wrapped=rowCells.map((cell,c)=>wrapSpans(
      isHeader?cell.spans.map(s=>({text:s.text,kind:s.kind==='plain'?'bold':s.kind})):cell.spans,
      colWidths[c],
    ));
    const height=Math.max(1,...wrapped.map(lines=>lines.length));
    for(let h=0;h<height;h++){
      const outer=rows.length?' '.repeat(columns):prefix;
      const rowSpans=outer?[{text:outer,kind:'plain'}]:[];
      rowSpans.push({text:'│',kind:'table'});
      for(let c=0;c<colCount;c++){
        const lineSpans=wrapped[c][h]??[];
        const used=cells(spansPlain(lineSpans));
        const pad=Math.max(0,colWidths[c]-used);
        rowSpans.push({text:' ',kind:'plain'});
        for(const seg of lineSpans)rowSpans.push(seg);
        rowSpans.push({text:' '.repeat(pad+1),kind:'plain'});
        rowSpans.push({text:'│',kind:'table'});
      }
      rows.push([spansPlain(rowSpans),'plain',undefined,undefined,rowSpans]);
    }
  };
  makeBorder('┌','┬','┐');
  renderDataRow(header,true);
  makeBorder('├','┼','┤');
  for(const rowCells of body)renderDataRow(rowCells,false);
  makeBorder('└','┴','┘');
}

function rowsFor(entry,width,now=Date.now(),t=uiText()){
  const toolState=entry.tool;
  const preview=toolState?.status==='running'?'':toolState?.preview;
  let display=entry.text;
  if(toolState){
    const running=toolState.status==='running';
    const ms=Math.max(0,(running?now:toolState.finishedAt)-toolState.startedAt), elapsed=(ms/1000).toFixed(1)+'s';
    display=running?`${spinnerAt(ms)} ${display}  ${elapsed}`:
      `${toolState.status==='error'?'✗':'✓'} ${display}  (${elapsed})`;
  }
  const prefix=entry.tone==='approval'?t.approvalLabel:Object.hasOwn(toneLabel,entry.tone)?toneLabel[entry.tone]:'  ';
  let cached=wrappedCache.get(entry);
  if(cached?.width===width&&cached.text===display&&cached.tone===entry.tone&&cached.preview===preview&&cached.prefix===prefix)return cached.rows;
  const columns=cells(prefix);
  const rows=[];
  const markdown=entry.tone==='assistant'||entry.tone==='notice', tool=entry.tone==='tool';
  let fence='',diffFence=false;
  const rawLines=scrub(display).split('\n');
  for(let idx=0;idx<rawLines.length;idx++){
    let text=rawLines[idx];
    const marker=markdown?/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text):null;
    if(marker&&(!fence||marker[1].startsWith(fence)&&!marker[2].trim())){
      fence=fence?'':marker[1];diffFence=Boolean(fence)&&marker[2].trim().toLowerCase()==='diff';
      continue;
    }
    if(markdown&&!fence){
      if(idx+1<rawLines.length&&text.includes('|')&&isTableSep(rawLines[idx+1])){
        const headerCells=splitTableRow(text);
        const bodyRows=[];
        idx+=2;
        while(idx<rawLines.length&&rawLines[idx].trim()&&rawLines[idx].includes('|')&&!/^ {0,3}(?:`{3,}|~{3,})/.test(rawLines[idx])){
          bodyRows.push(splitTableRow(rawLines[idx]));
          idx++;
        }
        idx--;
        pushTableRows(rows,{headerCells,bodyRows,prefix,columns,width});
        continue;
      }
      if(/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(text)){
        const outer=rows.length?' '.repeat(columns):prefix;
        const ruleWidth=Math.max(8,Math.min(width-columns,Math.floor((width-columns)*0.65)));
        rows.push([outer+'─'.repeat(ruleWidth),'rule']);
        continue;
      }
      const heading=/^(#{1,6})\s+(.+)$/.exec(text);
      if(heading){
        pushSpanRows(rows,{prefix,columns,spans:parseInlineMarkdown(heading[2].trim()),baseStyle:'heading',width});
        continue;
      }
      const quote=/^\s*>\s?(.*)$/.exec(text);
      if(quote){
        pushSpanRows(rows,{prefix,columns,firstLead:'│ ',contLead:'│ ',leadKind:'table',spans:parseInlineMarkdown(quote[1]),baseStyle:'quote',width});
        continue;
      }
      const bullet=/^(\s*)[-*+]\s+(.+)$/.exec(text);
      if(bullet){
        const indent=Math.min(8,bullet[1].length);
        const mark=' '.repeat(indent)+(indent>=2?'◦ ':'• ');
        const cont=' '.repeat(cells(mark));
        pushSpanRows(rows,{prefix,columns,firstLead:mark,contLead:cont,leadKind:'muted',spans:parseInlineMarkdown(bullet[2]),baseStyle:'plain',width});
        continue;
      }
      const ordered=/^(\s*)(\d+)\.\s+(.+)$/.exec(text);
      if(ordered){
        const indent=Math.min(8,ordered[1].length);
        const mark=' '.repeat(indent)+ordered[2]+'. ';
        const cont=' '.repeat(cells(mark));
        pushSpanRows(rows,{prefix,columns,firstLead:mark,contLead:cont,leadKind:'muted',spans:parseInlineMarkdown(ordered[3]),baseStyle:'plain',width});
        continue;
      }
      pushSpanRows(rows,{prefix,columns,spans:parseInlineMarkdown(text),baseStyle:'plain',width});
      continue;
    }
    let style=entry.tone==='user'?'user':entry.tone==='error'?'danger':entry.tone==='warn'?'warn':fence?'code':tool?'muted':'plain';
    if(entry.tone==='diff'||diffFence){
      const diff=diffTone(text);
      if(diff!=='plain')style=diff;
    }else if(tool){
      const sign=text.trimStart()[0];
      if(toolState?.status==='running'||sign==='▶')style='activity';
      else if(sign==='✓'||sign==='+')style='added';
      else if(sign==='✗'||sign==='-')style='danger';
    }
    const gutter=fence?'│ ':'';
    for(const part of wrap(text,Math.max(1,width-columns-gutter.length)))
      rows.push([(rows.length?' '.repeat(columns):prefix)+gutter+part,style]);
  }
  if(preview)rows.push(['    └ '+clip(preview,Math.max(1,width-6)),toolState.status==='error'?'danger':'muted']);
  wrappedCache.set(entry,{width,text:display,tone:entry.tone,preview,prefix,rows});
  return rows;
}
function clipPath(text,max){
  if(cells(text)<=max)return text;
  const root=text.startsWith('~/')?'~/':clip(text,1), budget=max-cells(root)-1;
  if(budget<1)return clip(text,max);
  // Show both the path root and deepest directories as space permits.
  const tail=[];let used=0;
  for(const unit of clusters(text).reverse()){
    const size=width(unit);
    if(used+size>budget)break;
    tail.unshift(unit);used+=size;
  }
  const suffix=tail.join(''), slash=suffix.indexOf('/');
  return root+'…'+(slash>0?suffix.slice(slash):suffix);
}

const home=homedir();
function compactHome(value){
  const path=line(value);
  return path===home||path.startsWith(home+'/')?'~'+path.slice(home.length):path.replace(/^\/Users\/[^/]+(?=\/|$)/,'~');
}

const brand='◆ Darwin',sep='  ·  ';
const pixels=[
  ' NNNNNNNNNN ',
  'NNNNNOOONNNN',
  'NNNNOOCECBNN',
  'NNNOOCCCCBBN',
  'NNNOWWWOCDNN',
  'NNOWWWWOONNN',
  'NOWWWWOOONNN',
  'NOONOOOONNNN',
  'NNNNONNONNNN',
  ' NNOONNOONN ',
];
const finchPalette={
  N:'8;25;46',
  O:'235;98;27',
  W:'198;64;16',
  C:'245;224;201',
  E:'11;26;45',
  B:'251;152;62',
  D:'205;99;32',
};
const pixelColor=(x,y)=>finchPalette[pixels[y][x]]??null;
const pixelSolid=(x,y)=>'OWCBD'.includes(pixels[y][x]);
const logo=Array.from({length:pixels.length/2},(_,i)=>{
  let plain='',colored='';
  for(let x=0;x<pixels[0].length;x++){
    const upper=pixelColor(x,2*i), lower=pixelColor(x,2*i+1);
    const plainUpper=pixelSolid(x,2*i), plainLower=pixelSolid(x,2*i+1);
    plain+=plainUpper?(plainLower?'█':'▀'):(plainLower?'▄':' ');
    const glyph=upper?(lower?'█':'▀'):(lower?'▄':' ');
    colored+=upper&&lower&&upper!==lower?`${CSI}38;2;${upper};48;2;${lower}m▀${resetStyle}`:
      upper||lower?`${CSI}38;2;${upper||lower}m${glyph}${resetStyle}`:' ';
  }
  return {plain,colored};
});
const logoGutter=2+pixels[0].length+3;
const modeTones={
  Plan:'activity','规划只读':'activity',
  'Auto-edit':'added','自动编辑':'added',
  'Full-auto':'danger','全自动':'danger',
  'Bypass permissions':'danger','跳过确认':'danger',
};

function fuzzy(query,text){
  const haystack=text.toLowerCase();
  let index=-1;
  for(const char of query.toLowerCase())if((index=haystack.indexOf(char,index+1))<0)return false;
  return true;
}

function completions(before,after,commands,files,t=uiText()){
  if(!after&&/^\/[\w.-]*$/.test(before)){
    const matches=commands.flatMap(command=>{
      const [name,description,takesArg]=typeof command==='string'?[command]:Array.isArray(command)?command:
        [command?.name,command?.description,command?.takesArg];
      return typeof name==='string'&&/^\/[\w.-]{1,40}$/.test(name)&&name.startsWith(before)?
        [{name,description:line(description??t.commands[name]),takesArg:takesArg===true}]:[];
    }).sort((a,b)=>Number(b.name===before)-Number(a.name===before));
    return matches.length?{matches,replace:0}:null;
  }
  const mention=files&&(!after||/^\s/.test(after))&&/(?:^|\s)@(\S*)$/.exec(before);
  if(!mention)return null;
  const matches=[];
  for(const path of files())if(fuzzy(mention[1],path)){
    matches.push({name:path});
    if(matches.length===60)break;
  }
  return matches.length?{matches,replace:clusters('@'+mention[1]).length}:null;
}

const isActiveAgent=agent=>agent.id!=='main'&&(agent.kind==='command'?agent.status==='running':
  agent.kind==='room'||agent.status==='running'||agent.status==='queued'||agent.attention===true);

const visibleAgents=(header,agentNav=-1)=>{
  const list=Array.isArray(header.agents)&&header.agents.length>1?header.agents:[];
  if(!list.length)return [];
  const activeId=header.activeAgentId||'main';
  if(activeId!=='main'||agentNav>=0)return list;
  if(!list.some(isActiveAgent))return [];
  const passive=list.filter(agent=>!(agent.kind==='command'&&agent.status!=='running'));
  return passive.length>1?passive:[];
};

const uuidV7Re=/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const shortSessionId=id=>id.length>8?(uuidV7Re.test(id)?id.slice(-8):id.slice(0,8)):id;

function buildStatusLine({left,extras=[],cwd,sessionId,baseRight,navLabel,contentWidth}){
  const fullRight=navLabel?[baseRight,navLabel].filter(Boolean).join(sep):baseRight;
  const fullSession=sessionId||'';
  const shortSession=sessionId?shortSessionId(sessionId):'';
  const minCwd=cwd?Math.min(4,cells(cwd)):0;
  const tryFit=(sessionTag,rightText,{requireFullCwd=false,cwdMin=0,extraCount=extras.length}={})=>{
    const rightWidth=rightText?cells(rightText):0;
    const baseParts=left?[left]:[];
    for(let i=0;i<extraCount;i++)baseParts.push(extras[i]);
    const baseText=baseParts.join(sep);
    if(rightWidth&&cells(baseText)+rightWidth+(baseText?2:0)>contentWidth)return null;
    const avail=contentWidth-cells(baseText)-(rightWidth?rightWidth+2:0);
    if(avail<0)return null;
    const needSession=sessionTag?cells(sessionTag)+(baseText?sep.length:0):0;
    if(sessionTag&&avail<needSession)return null;
    const parts=[...baseParts];
    if(cwd){
      const sepBeforeCwd=parts.length?sep.length:0;
      const sepBetweenCwdAndSession=sessionTag&&!baseText?sep.length:0;
      const cwdBudget=avail-needSession-sepBeforeCwd-sepBetweenCwdAndSession;
      const needed=requireFullCwd?cells(cwd):Math.min(cwdMin,cells(cwd));
      if(cwdBudget>=needed&&cwdBudget>=minCwd)parts.push(clipPath(cwd,cwdBudget));
      else if(requireFullCwd||cwdMin>0)return null;
    }
    if(sessionTag)parts.push(sessionTag);
    const text=parts.join(sep);
    return rightWidth?text+' '.repeat(Math.max(0,contentWidth-cells(text)-rightWidth))+rightText:text;
  };
  const tryWithExtras=(sessionTag,rightText,opts={})=>{
    for(let extraCount=extras.length;extraCount>=0;extraCount--){
      const fitted=tryFit(sessionTag,rightText,{...opts,extraCount});
      if(fitted!==null)return fitted;
    }
    return null;
  };
  if(!sessionId){
    const rightText=fullRight&&cells(left)+cells(fullRight)+(left?2:0)<=contentWidth?fullRight:
      baseRight&&cells(left)+cells(baseRight)+(left?2:0)<=contentWidth?baseRight:'';
    return tryWithExtras('',rightText)??tryFit('',rightText,{extraCount:0})??left;
  }
  const compactMin=cwd?Math.min(8,cells(cwd)):0;
  return (
    tryFit(fullSession,fullRight,{requireFullCwd:true})??
    tryFit(fullSession,fullRight,{cwdMin:compactMin})??
    tryFit(shortSession,fullRight,{requireFullCwd:true})??
    tryFit(shortSession,fullRight)??
    (extras.length?(
      tryWithExtras(fullSession,fullRight,{requireFullCwd:true})??
      tryWithExtras(fullSession,fullRight,{cwdMin:compactMin})??
      tryWithExtras(shortSession,fullRight,{requireFullCwd:true})??
      tryWithExtras(shortSession,fullRight)
    ):null)??
    tryWithExtras(fullSession,baseRight,{requireFullCwd:true})??
    tryWithExtras(fullSession,baseRight,{cwdMin:compactMin})??
    tryWithExtras(shortSession,baseRight,{requireFullCwd:true})??
    tryWithExtras(shortSession,baseRight)??
    tryWithExtras(fullSession,'')??
    tryWithExtras(shortSession,'')??
    tryWithExtras('',baseRight)??
    tryWithExtras('','')??
    left
  );
}

function formatDuration(ms){
  const sec=Math.max(0,ms)/1000;
  if(sec<10)return sec.toFixed(1)+'s';
  if(sec<60)return Math.round(sec)+'s';
  const m=Math.floor(sec/60), s=Math.round(sec%60);
  return s?`${m}m ${s}s`:`${m}m`;
}
function formatTokens(n){
  if(!Number.isFinite(n)||n<=0)return '';
  return n>=1000?`${(n/1000).toFixed(1)}k tokens`:`${Math.round(n)} tokens`;
}
function formatBytes(n){
  if(!Number.isFinite(n)||n<0)return '';
  if(n<1024)return `${n} B`;
  if(n<1024*1024)return `${(n/1024).toFixed(1)} KB`;
  return `${(n/(1024*1024)).toFixed(1)} MB`;
}

const subcommandBins=new Set(['git','npm','pnpm','yarn','npx','docker','kubectl','tailscale','go','cargo','uv','gh','darwin','lark-cli','flux','brew','make','python','python3','node']);
function bashBriefToken(cmd){
  let text=line(cmd).trim();
  while(/^[A-Za-z_][\w]*=(?:'[^']*'|"[^"]*"|\S+)\s+/.test(text))text=text.replace(/^[A-Za-z_][\w]*=(?:'[^']*'|"[^"]*"|\S+)\s+/,'');
  text=text.replace(/^(?:sudo|env)\s+/,'');
  const firstPart=text.split(/\s*(?:&&|\|\||;|\|)\s*/)[0]?.trim()||'';
  const tokens=firstPart.split(/\s+/).filter(Boolean);
  if(!tokens.length)return 'bash';
  const bin=tokens[0].split('/').at(-1)||tokens[0];
  const sub=tokens[1];
  if(subcommandBins.has(bin)&&sub&&/^[a-zA-Z][\w:-]{0,20}$/.test(sub)&&!['in','do','then','else','fi'].includes(sub))return `${bin} ${sub}`;
  return bin;
}
function exploreTargetLabel(tool){
  const summary=line(tool.summary).trim();
  if(!summary)return tool.label;
  if(tool.label==='read'){
    const cleaned=summary.replace(/:\d+(?:-\d+)?$/,'');
    return cleaned.split('/').filter(Boolean).at(-1)||cleaned;
  }
  return summary.length>28?clip(summary,27)+'…':summary;
}
function toolFoldKind(entry){
  const t=entry.tool;
  if(!t||t.status==='running')return null;
  if(t.label==='bash')return 'command';
  if(t.label==='read'||t.label==='grep'||t.label==='find'||t.label==='ls')return 'explore';
  return null;
}
function spanRow(spans,baseStyle='plain'){
  return [spansPlain(spans),baseStyle,undefined,undefined,spans];
}
function renderFoldedToolGroup(group,contentWidth,{showHint=false,t=uiText()}={}){
  const items=group.entries.map(e=>e.tool);
  const count=items.length;
  const failed=items.filter(item=>item.status==='error').length;
  const icon=failed===count?'✗':'●';
  const iconKind=failed===count?'danger':failed>0?'warn':'added';
  const hint=showHint?t.expandHint:'';
  let verb, subject, detailParts;
  if(group.kind==='command'){
    verb=t.ranVerb;
    subject=t.ranSubject(count);
    if(count===1){
      const cmd=line(items[0].summary||'bash');
      const errNote=items[0].status==='error'&&items[0].preview?` · ${line(items[0].preview)}`:'';
      detailParts=[cmd+errNote];
    }else{
      const counts=new Map();
      for(const item of items){
        const tok=bashBriefToken(item.summary);
        counts.set(tok,(counts.get(tok)??0)+1);
      }
      detailParts=[...counts.entries()].map(([tok,n])=>n>1?`${tok} ×${n}`:tok);
      if(failed)detailParts.push(t.failedCount(failed));
    }
  }else{
    const allReads=items.every(item=>item.label==='read');
    const seen=[], seenSet=new Set();
    for(const item of items){
      const name=exploreTargetLabel(item);
      if(!seenSet.has(name)){seenSet.add(name);seen.push(name);}
    }
    verb=t.exploredVerb(allReads);
    subject=t.exploredSubject(allReads,allReads?seen.length:count);
    detailParts=seen;
    if(failed)detailParts=[...detailParts,t.failedCount(failed)];
  }
  const sepText=group.kind==='command'?' · ':', ';
  const rawDetail=detailParts.join(sepText);
  const headWidth=cells(`  ${icon} ${verb}${subject}`);
  const hintWidth=cells(hint);
  const detailBudget=contentWidth-headWidth-hintWidth-3; // " ()"
  let detailText='';
  if(rawDetail&&detailBudget>=6){
    const clipped=cells(rawDetail)<=detailBudget?rawDetail:clip(rawDetail,Math.max(1,detailBudget-1)).trimEnd()+'…';
    detailText=` (${clipped})`;
  }
  const fitsHint=hint&&headWidth+cells(detailText)+hintWidth<=contentWidth;
  return spanRow([
    {text:'  ',kind:'plain'},
    {text:icon,kind:iconKind},
    {text:' ',kind:'plain'},
    {text:verb,kind:'boldWarn'},
    {text:subject,kind:'plain'},
    ...(detailText?[{text:detailText,kind:'muted'}]:[]),
    ...(fitsHint?[{text:hint,kind:'muted'}]:[]),
  ]);
}
function renderFoldedBurst(burst,contentWidth,t=uiText()){
  const groups=[];
  for(const entry of burst){
    const kind=toolFoldKind(entry);
    const prev=groups.at(-1);
    if(prev&&prev.kind===kind)prev.entries.push(entry);
    else groups.push({kind,entries:[entry]});
  }
  const rows=[];
  if(groups.length>3){
    rows.push(renderFoldedToolGroup(groups[0],contentWidth,{t}));
    const middle=groups.slice(1,-2);
    let explores=0, commandsCount=0;
    for(const g of middle){
      if(g.kind==='command')commandsCount+=g.entries.length;
      else explores+=g.entries.length;
    }
    const total=explores+commandsCount;
    const joiner=t.langName.startsWith('中文')?'，':', ';
    const breakdown=[explores?t.readsCount(explores):'',commandsCount?t.commandsCount(commandsCount):''].filter(Boolean).join(joiner);
    rows.push(spanRow([{text:t.moreActions(total,breakdown),kind:'muted'}],'muted'));
    rows.push(renderFoldedToolGroup(groups.at(-2),contentWidth,{t}));
    rows.push(renderFoldedToolGroup(groups.at(-1),contentWidth,{showHint:true,t}));
  }else{
    for(let i=0;i<groups.length;i++)rows.push(renderFoldedToolGroup(groups[i],contentWidth,{showHint:i===groups.length-1,t}));
  }
  return rows;
}
function renderCollapsibleEntry(entry,showDetails,contentWidth,t=uiText()){
  if(entry.tone==='thinking'){
    const meta=entry.meta??{};
    const dur=Number.isFinite(meta.durationMs)?formatDuration(meta.durationMs):'';
    const tok=formatTokens(meta.tokens);
    const hasDetails=Boolean(entry.details?.length);
    const arrow=showDetails&&hasDetails?'▾':'▸';
    const label=dur?t.thoughtFor(dur,tok):t.thoughtProcess(tok)||entry.text;
    const hint=!showDetails&&hasDetails?t.expandHint:'';
    const rows=[spanRow([
      {text:`  ${arrow} ${label}`,kind:'muted'},
      ...(hint&&cells(`  ${arrow} ${label}${hint}`)<=contentWidth?[{text:hint,kind:'muted'}]:[]),
    ],'muted')];
    if(showDetails&&hasDetails){
      for(const detail of entry.details){
        for(const text of wrap(scrub(detail),Math.max(1,contentWidth-8)))
          rows.push(spanRow([{text:'      │ ',kind:'table'},{text,kind:'quote'}],'quote'));
      }
    }
    return rows;
  }
  if(entry.tone==='attachment'){
    const list=Array.isArray(entry.attachments)?entry.attachments:[];
    const count=list.length||entry.details?.length||1;
    const hasDetails=Boolean(entry.details?.length);
    const arrow=showDetails&&hasDetails?'▾':'▸';
    const note=entry.meta?.visionModel?` · ${t.visionVia(entry.meta.visionModel)}`:(entry.meta?.note?` · ${line(entry.meta.note)}`:'');
    const label=`${t.attached(count)}${note}`;
    const hint=!showDetails&&hasDetails?t.expandHint:'';
    const rows=[spanRow([
      {text:`  ${arrow} ${label}`,kind:'muted'},
      ...(hint&&cells(`  ${arrow} ${label}${hint}`)<=contentWidth?[{text:hint,kind:'muted'}]:[]),
    ],'muted')];
    if(showDetails&&hasDetails){
      for(const detail of entry.details){
        for(const text of wrap(scrub(detail),Math.max(1,contentWidth-6)))
          rows.push(spanRow([{text:'      '+text,kind:'muted'}],'muted'));
      }
    }
    return rows;
  }
  return null;
}
function renderStepsBlock(steps,stepsActivity,contentWidth,room,now,stepsSince,t=uiText()){
  if(!Array.isArray(steps)||!steps.length||room<1)return [];
  const total=steps.length;
  const doneCount=steps.filter(s=>s.status==='done').length;
  const activeIndex=steps.findIndex(s=>s.status==='in_progress');
  const activeStep=activeIndex>=0?steps[activeIndex]:null;
  const hasFailed=steps.some(s=>s.status==='failed');
  const allDone=steps.every(s=>s.status==='done'||s.status==='skipped');
  const icon=activeStep?spinnerAt(Math.max(0,now-(stepsSince??now))):allDone?'✓':hasFailed?'✗':'○';
  const iconKind=activeStep?'activity':allDone?'added':hasFailed?'danger':'muted';
  const subtitle=line(stepsActivity)||(allDone?t.stepsDone:hasFailed&&!activeStep?t.stepsFailed:'');
  if(room===1){
    const brief=activeStep?line(activeStep.title):subtitle;
    const tail=brief?' · '+brief:'';
    return [spanRow([
      {text:'  ',kind:'plain'},
      {text:icon,kind:iconKind},
      {text:t.stepsCount(doneCount,total),kind:'plain'},
      ...(tail?[{text:tail,kind:'muted'}]:[]),
    ])];
  }
  const rows=[spanRow([
    {text:'  ',kind:'plain'},
    {text:icon,kind:iconKind},
    {text:t.stepsCount(doneCount,total),kind:'plain'},
    ...(subtitle?[{text:' · '+subtitle,kind:'muted'}]:[]),
  ])];
  const maxVisible=room-1;
  let shown=steps, hidden=0;
  if(steps.length>maxVisible){
    const slotCount=Math.max(1,maxVisible-1);
    const pivot=activeIndex>=0?activeIndex:steps.findIndex(s=>s.status==='pending');
    const anchor=pivot>=0?pivot:steps.length-1;
    const start=Math.max(0,Math.min(anchor-Math.floor(slotCount/2),steps.length-slotCount));
    shown=steps.slice(start,start+slotCount);
    hidden=steps.length-shown.length;
  }
  for(let i=0;i<shown.length;i++){
    const step=shown[i];
    const lead=i===0?'  └ ':'    ';
    const [sIcon,sIconKind,titleKind]=step.status==='in_progress'?['●','warn','warn']:
      step.status==='done'?['✓','added','muted']:
        step.status==='failed'?['✗','danger','danger']:
          step.status==='skipped'?['–','muted','muted']:['○','muted','plain'];
    const titleBudget=Math.max(4,contentWidth-cells(lead)-2);
    const rawTitle=line(step.title);
    const title=cells(rawTitle)<=titleBudget?rawTitle:clip(rawTitle,titleBudget-1).trimEnd()+'…';
    rows.push(spanRow([
      {text:lead,kind:i===0?'rule':'plain'},
      {text:sIcon,kind:sIconKind},
      {text:' ',kind:'plain'},
      {text:title,kind:titleKind},
    ]));
  }
  if(hidden>0)rows.push(spanRow([{text:t.stepsMore(hidden),kind:'muted'}],'muted'));
  return rows;
}

function buildDarwinLayout({columns=80,rows=24,header={},entries=[],showDetails=false,language,
  kind='compose',draft=[],caret=draft.length,commands=[],menu,suggestionIndex=0,suggestionStart,picker,agentNav=-1,now=Date.now(),activitySince=now,activity,steps=[],stepsActivity='',stepsSince=now,stream=null}={}){
  const t=uiText(language??header.language);
  const w=Math.min(360,Math.max(2,columns||80)),h=Math.max(1,rows||24);
  const contentWidth=w-1;
  const normal=kind==='compose', composing=normal||kind==='busy', dq=composing?'❯ ':'? ';
  const draftUnits=typeof draft==='string'?clusters(scrub(draft)):draft.map(scrub);
  const before=draftUnits.slice(0,caret).join(''), after=draftUnits.slice(caret).join('');
  const renderRange=Math.max(1,contentWidth-cells(dq));
  const beforeRows=wrap(before,renderRange), all=wrap(before+after,renderRange);
  const atEnd=cells(beforeRows.at(-1))>=renderRange;
  if(atEnd) {
    beforeRows.push('');
    if(!all[beforeRows.length-1])all[beforeRows.length-1]='';
  }
  const index=beforeRows.length-1, col=cells(beforeRows.at(-1))+cells(dq)+1;
  const maxDraft=composing?Math.min(4,Math.max(1,h-8)):1;
  const first=Math.max(0,index-maxDraft+1);
  const matches=composing&&h>=5?(menu===undefined?completions(before,after,commands,undefined,t):menu)?.matches??[]:[];
  const suggestions=matches.map(({name})=>name);
  const agents=picker?[]:visibleAgents(header,agentNav);
  const activeAgentId=header.activeAgentId||'main';
  const subagent=agents.length>0&&activeAgentId!=='main';
  const activeAgent=agents.find(agent=>agent.id===activeAgentId);
  const placeholderText=activeAgent?.kind==='room'?t.placeholderRoom:
    activeAgent?.kind==='command'?t.placeholderCommand:t.placeholderMain;
  const showPlaceholder=normal&&h>=5&&draftUnits.length===0;
  const draftTone=showPlaceholder?'muted':'plain';
  const draftLines=all.slice(first,first+maxDraft).map((value,i)=>{
    const text=(first+i===0?dq:' '.repeat(cells(dq)))+(showPlaceholder&&i===0?placeholderText:value);
    const style=!showPlaceholder&&first+i===0&&slashToken.test(text)?'slashDraft':i===0?draftTone:'plain';
    return [text,style];
  });
  const state=line(header.state), access=line(header.mode), model=line(header.model), cwd=compactHome(header.cwd), sessionId=line(header.sessionId);
  const agentMode=Object.hasOwn(modeTones,access);
  const accessLabel=kind==='approval'||!agentMode?line(header.permissions)||access:access;
  const enabledStatus=new Set(Array.isArray(header.statusLine)?header.statusLine:DEFAULT_STATUS_LINE_ITEMS);
  const showMode=enabledStatus.has('mode')||kind==='approval'||(!agentMode&&Boolean(line(header.permissions)));
  const modeLabel=showMode&&accessLabel?'● '+accessLabel:'';
  const shownModel=enabledStatus.has('model')?model:'';
  const context=enabledStatus.has('context')?line(header.context):'';
  const fixed=[modeLabel,context].filter(Boolean);
  const modelWidth=contentWidth-cells(fixed.join(sep))-(fixed.length?sep.length:0);
  const left=clip([modeLabel,shownModel?clipPath(shownModel,Math.max(0,modelWidth)):'',context].filter(Boolean).join(sep),contentWidth);
  const extras=[];
  if(enabledStatus.has('git-branch')&&line(header.gitBranch))extras.push('git:'+line(header.gitBranch));
  if(enabledStatus.has('vision-model')&&line(header.visionModel))extras.push('eye:'+line(header.visionModel));
  if(enabledStatus.has('speed-tier')&&line(header.speedTier))extras.push('speed:'+line(header.speedTier));
  if(enabledStatus.has('context-used')&&line(header.contextUsed))extras.push(line(header.contextUsed));
  if(enabledStatus.has('total-input-tokens')&&line(header.totalInputTokens))extras.push('in '+line(header.totalInputTokens));
  if(enabledStatus.has('total-output-tokens')&&line(header.totalOutputTokens))extras.push('out '+line(header.totalOutputTokens));
  if(enabledStatus.has('darwin-version')&&line(header.version))extras.push('v'+line(header.version));
  const streaming=header.streaming===true, thinking=header.thinking===true||header.modelPending===true;
  const elapsed=Math.max(0,now-activitySince);
  const baseRight=streaming||thinking?`${spinnerAt(elapsed)} ${(elapsed/1000).toFixed(1)}s`:
    composing&&enabledStatus.has('shortcuts')?[...(normal&&header.canCyclePermission===true?[t.modeShiftTab]:[]),t.detailsShortcut].join(sep):'';
  const navLabel=agents.length&&agentNav<0&&composing&&!streaming&&!thinking?
    (subagent?(activeAgent?.kind==='room'?t.navEscRoom:t.navEscAgent):(agents.some(agent=>agent.kind==='room')?t.navRoom:t.navAgents)):'';
  const status=buildStatusLine({
    left,extras,
    cwd:enabledStatus.has('cwd')?cwd:'',
    sessionId:enabledStatus.has('session-id')?sessionId:'',
    baseRight,navLabel,contentWidth,
  });
  const statusRow=[status,modeLabel&&agentMode?modeTones[access]:'muted',modeLabel.length];
  const {attempt,maxRetries}=header.modelRetry??{};
  const retry=Number.isSafeInteger(attempt)&&Number.isSafeInteger(maxRetries)&&attempt>=1&&attempt<=maxRetries&&maxRetries<=10;
  const runtime=streaming?t.streaming:thinking?(retry?t.retrying(attempt,maxRetries):t.thinking):
    kind==='busy'&&/^(?:Running|Working|运行中|处理中|思考中)/i.test(state)?state:'';
  // Shrinking a live terminal never clears the draft or exits raw mode. The
  // start-up gate chooses readline for already-small terminals.
  if(h<5&&!picker) {
    const details=h>1&&status;
    const rows=[[brand,'accent'],...draftLines,...(details?[statusRow]:[])].slice(-h);
    const cursorRow=Math.max(0,rows.length-(details?1:0)-1);
    return {w,h,contentWidth,compact:true,top:[],history:[],stableHistoryRows:0,hints:[],footer:rows,
      tail:rows,cursorInTail:cursorRow,column:Math.min(w,col),suggestions,hasWelcome:false};
  }
  const frameBox=h>=6, rule=['─'.repeat(contentWidth),'rule'];
  const viewPrefix=activeAgent?.kind==='command'?t.viewCommand:activeAgent?.kind==='room'?t.viewRoom:t.viewSubagent;
  const topSession=sessionId&&!subagent?(
    cells([brand,cwd,sessionId].filter(Boolean).join(' · '))<=contentWidth?sessionId:
      sessionId.length>8&&cells([brand,cwd,shortSessionId(sessionId)].filter(Boolean).join(' · '))<=contentWidth?shortSessionId(sessionId):''
  ):'';
  const location=subagent?viewPrefix+line(activeAgent?.label??activeAgentId)+
    (agentNav<0?t.escSwitchHint:''):[cwd,topSession].filter(Boolean).join(' · ');
  let top=h<5?[]:[[[brand,location].filter(Boolean).join(' · '),'accent',brand.length]];
  const contextual=frameBox&&(agentNav>=0?t.agentNavHint:kind==='approval'?t.approvalHint:kind==='select'?t.selectBackHint:runtime?[runtime,
    kind==='busy'&&draftUnits.length?t.ctrlCClear:t.escInterrupt].join(sep):'');
  const footer=[
    ...(frameBox&&!picker?[rule]:[]),
    ...(!picker?draftLines:[]),
    ...(frameBox&&!picker?[rule]:[]),
    ...(h>=5?[statusRow]:[]),
  ];
  const queued=Array.isArray(header.queued)?header.queued.map(line).filter(Boolean):[];
  const showQueued=!picker&&!suggestions.length&&frameBox&&queued.length>0;
  const activeSteps=Array.isArray(steps)&&steps.length&&!picker&&!suggestions.length&&frameBox?steps:[];
  const hintRows=suggestions.length?2:Number(Boolean(contextual))+Number(showQueued)+(activeSteps.length?Math.min(activeSteps.length+1,6):0);
  const selected=agentNav>=0?agentNav:Math.max(0,agents.findIndex(agent=>agent.id===activeAgentId));
  const available=h-top.length-footer.length-hintRows-1;
  let limit=Math.max(0,Math.min(5,available)), start=Math.max(0,selected-limit+1);
  if(activity&&!picker&&frameBox&&h>=10&&!agents.slice(start,start+limit).some(agent=>agent.id===activity.viewId)){
    const {status,ts,startedAt,finishedAt}=activity;
    const running=status==='running', failed=status==='error';
    const duration=startedAt==null?'':(Math.max(0,(running?now:finishedAt??startedAt)-startedAt)/1000).toFixed(1)+'s';
    const state=[running?t.activityRunning:failed?t.activityFailed:'',duration].filter(Boolean).join(' ');
    const right=cells(state)+16<=contentWidth?state:'';
    const clock=ts??startedAt;
    const command=line(activity.command), label=line(activity.label);
    const head=[clock==null?'':`[${new Date(clock).toTimeString().slice(0,8)}]`,label==='bash'&&command?'':label,command].filter(Boolean).join(' ');
    const budget=contentWidth-4-(right?cells(right)+2:0);
    const arrow='  →  ', preview=line(activity.preview);
    const result=!running&&preview&&budget>=16?clip(preview,budget-arrow.length-Math.min(cells(head),Math.floor(budget*2/3))):'';
    const body=result?clip(head,budget-arrow.length-cells(result))+arrow+result:clip(head,budget);
    const left=`  ${running?'●':failed?'✗':'✓'} ${body}`;
    const activityRow=[right?left+' '.repeat(contentWidth-cells(left)-cells(right))+right:left,'muted',left.length,
      running?'warn':failed?'danger':'added'];
    footer.splice(-1,0,activityRow,rule);
    limit=Math.max(0,Math.min(5,available-2));
    start=Math.max(0,selected-limit+1);
  }
  if(h>=10&&agents.length){
    for(const [i,agent] of agents.slice(start,start+limit).entries()){
      const running=agent.status==='running', current=agent.id===activeAgentId, focused=agentNav===start+i;
      const duration=Math.max(0,(running?now:agent.finishedAt??now)-(agent.startedAt??now));
      const icon=running?spinnerAt(agent.startedAt===undefined?now:duration):agent.status==='error'?'✗':agent.attention?'!':current?'●':agent.status==='done'?'✓':'○';
      const iconTone=running?'activity':agent.status==='error'?'danger':agent.attention?'warn':current?'accent':agent.status==='done'?'added':'muted';
      const label=(focused?'❯ ':'  ')+icon+' '+line(agent.label);
      const meta=line(agent.meta)||(agent.startedAt!==undefined&&(running||agent.finishedAt!==undefined)?(duration/1000).toFixed(1)+'s':'');
      footer.push([label+(meta?'  '+meta:''),current||focused?'accent':'muted',label.length,iconTone]);
    }
  }
  let hasWelcome=false;
  if(!entries.length&&!picker&&!subagent&&h>=12&&contentWidth>=logoGutter+'Darwin CLI 0.1.0'.length&&
    h>=logo.length+1+footer.length+hintRows){
    const infoWidth=contentWidth-logoGutter;
    const welcomeCwd=sessionId?(
      cells([cwd,sessionId].filter(Boolean).join(' · '))<=infoWidth?[cwd,sessionId].filter(Boolean).join(' · '):
        cells([cwd,shortSessionId(sessionId)].filter(Boolean).join(' · '))<=infoWidth?[cwd,shortSessionId(sessionId)].filter(Boolean).join(' · '):cwd
    ):cwd;
    const welcome=[`Darwin CLI ${line(header.version)||'0.1.0'}`,
      [model||t.welcomeNoModel,line(header.metaSummary)].filter(Boolean).join(' · '),welcomeCwd,
      (access?'● '+access+' · ':'')+t.welcomeShiftTab,t.welcomeQuick];
    top=[['','plain'],...logo.map(({plain},i)=>['  '+plain+'   '+
      (cells(welcome[i])<=infoWidth?welcome[i]:clip(welcome[i],infoWidth-1).trimEnd()+'…'),'logo',i])];
    hasWelcome=true;
  }
  let hints=contextual?[[contextual,'muted']]:[];
  let pickerRow=0,pickerColumn=1;
  let nextSuggestionStart=0, suggestionPageSize=1;
  if(picker){
    const room=h-top.length-footer.length-(h>=8?1:0);
    const hasSub=Boolean(picker.subtitle);
    const divider=frameBox&&room>=5, title=room>=2, subtitle=hasSub&&room>=6, filter=picker.searchable&&room>=3, help=room>=4;
    const base=Number(divider)+Number(title)+Number(subtitle)+Number(filter)+Number(help);
    const preview=picker.preview.slice(0,Math.min(6,Math.max(0,room-base-1)));
    const desiredChoices=Math.min(8,Math.max(1,picker.choices.length));
    let slack=Math.max(0,room-base-preview.length-desiredChoices);
    const bottomDivider=frameBox&&slack>=1;
    slack-=Number(bottomDivider);
    const gapTop=slack>=1&&(title||subtitle||filter||preview.length>0);
    slack-=Number(gapTop);
    const gapBottom=help&&slack>=1;
    const limit=Math.min(8,Math.max(1,room-base-preview.length-Number(bottomDivider)-Number(gapTop)-Number(gapBottom)));
    const start=Math.max(0,picker.selected-limit+1);
    const visible=picker.choices.slice(start,start+limit);
    const rawLabels=visible.map(item=>(picker.multi?(picker.checked?.has(item.value)?'[x] ':'[ ] '):'')+line(item.label));
    const badges=visible.map(({badge})=>badge?'  ['+line(badge)+']':'');
    const descs=visible.map(({description})=>line(description));
    const maxDesc=Math.max(0,...descs.map(cells));
    const maxLabel=Math.max(0,...rawLabels.map((text,i)=>cells(text)+cells(badges[i])));
    const labelWidth=maxDesc&&4+maxLabel+maxDesc>contentWidth?
      Math.min(maxLabel,Math.max(16,contentWidth-4-Math.min(maxDesc,Math.floor(contentWidth*0.45)))):maxLabel;
    const choices=rawLabels.map((raw,i)=>{
      const budget=labelWidth-cells(badges[i]);
      const title=cells(raw)<=budget?raw:clip(raw,budget-1)+'…';
      const selected=start+i===picker.selected, label=(selected?'❯ ':'  ')+title+badges[i];
      const desc=descs[i]?' '.repeat(Math.max(2,labelWidth+4-cells(label)))+descs[i]:'';
      return [label+desc,selected?'accent':'plain',desc?label.length:undefined];
    });
    const keys=picker.searchable||picker.multi?'':picker.items.map(item=>item.key).filter(key=>key&&clusters(key).length===1).join('/');
    const range=picker.choices.length>visible.length?`${start+1}–${start+visible.length}/${picker.choices.length} · `:'';
    const filterEmpty=picker.multi&&!picker.query;
    const filterText=filterEmpty?t.pickerSearchPlaceholder:t.pickerFilter+picker.query;
    const helpLine=picker.multi?t.pickerMultiHelp:(keys?t.pickerDirect(keys):'')+t.pickerHelp;
    hints=[...(divider?[rule]:[]),...(title?[[line(picker.title),'accent']]:[]),
      ...(subtitle?[[line(picker.subtitle),'muted']]:[]),
      ...preview.map(text=>['  '+text,diffTone(text)]),...(filter?[[filterText,filterEmpty?'muted':'plain']]:[]),
      ...(gapTop?[['','plain']]:[]),
      ...(choices.length?choices:[[t.pickerEmpty,'muted']]),
      ...(gapBottom?[['','plain']]:[]),
      ...(help?[['  '+range+helpLine,'muted']]:[]),
      ...(bottomDivider?[rule]:[])];
    pickerRow=Number(divider)+Number(title)+Number(subtitle)+preview.length+(filter?0:Number(gapTop)+picker.selected-start);
    if(filter)pickerColumn=filterEmpty?1:cells(clip(filterText,contentWidth))+1;
  }else if(suggestions.length){
    const selected=Math.min(suggestionIndex,matches.length-1);
    const room=h-top.length-footer.length-(entries.length?2:1);
    if(h>=12&&room>=1){
      const count=Math.min(6,room);
      let start=typeof suggestionStart==='number'?Math.max(0,Math.min(suggestionStart,Math.max(0,matches.length-count))):
        Math.max(0,selected-count+1);
      if(selected<start)start=selected;
      else if(selected>=start+count)start=selected-count+1;
      nextSuggestionStart=start;suggestionPageSize=count;
      const visible=matches.slice(start,start+count);
      const nameWidth=Math.max(...visible.map(({name})=>cells(line(name))));
      const range=matches.length>visible.length?`${start+1}–${start+visible.length}/${matches.length} · `:'';
      hints=[...visible.map(({name,description},i)=>{
        const active=start+i===selected, label=(active?'❯ ':'  ')+line(name);
        return [label+(description?' '.repeat(nameWidth-cells(line(name))+2)+description:''),active?'accent':'muted',label.length];
      }),['  '+range+t.menuHint,'muted']];
    }else{
      const label='❯ '+line(matches[selected].name);
      hints=[[`${label}  ·  ${selected+1}/${matches.length}  ·  ↑↓ · Tab · Esc`,'accent',label.length]];
    }
  }
  if(activeSteps.length){
    const stepRoom=Math.max(0,h-top.length-footer.length-hints.length-Number(showQueued)-(entries.length?2:1));
    const stepRows=renderStepsBlock(activeSteps,stepsActivity,contentWidth,h>=12?stepRoom:Math.min(1,stepRoom),now,stepsSince,t);
    if(stepRows.length)hints=[...stepRows,...hints];
  }
  if(showQueued){
    const suffix=queued.length>1?t.queuedMany(queued.length):t.queuedSingle;
    const latest=queued.at(-1);
    const budget=Math.max(4,contentWidth-cells('  ▸ ')-cells(suffix));
    const shown=cells(latest)<=budget?latest:clip(latest,budget-1)+'…';
    hints.push(['  ▸ '+shown+suffix,'muted']);
    if(top.length+hints.length+footer.length>h){top=[];hasWelcome=false;}
  }
  const history=[];
  let stableHistoryRows=0, stillStable=true;
  let trailingFoldStart=entries.length;
  if(!showDetails){
    while(trailingFoldStart>0&&toolFoldKind(entries[trailingFoldStart-1]))trailingFoldStart--;
  }
  for(let i=0;i<entries.length;i++){
    const entry=entries[i];
    if(stillStable&&(entry===stream||entry.tool?.status==='running'||(!showDetails&&i>=trailingFoldStart)))stillStable=false;
    if(!showDetails&&toolFoldKind(entry)){
      if(i&&entries[i-1].tone!=='tool')history.push(['','plain']);
      const burst=[entry];
      while(i+1<entries.length&&toolFoldKind(entries[i+1]))burst.push(entries[++i]);
      for(const row of renderFoldedBurst(burst,contentWidth,t))history.push(row);
      if(stillStable)stableHistoryRows=history.length;
      continue;
    }
    const needGap=i&&!(entry.tone==='tool'&&entries[i-1].tone==='tool')&&!(entry.tone==='attachment'&&entries[i-1].tone==='user');
    if(needGap)history.push(['','plain']);
    const special=renderCollapsibleEntry(entry,showDetails,contentWidth,t);
    if(special){
      for(const row of special)history.push(row);
    }else{
      for(const row of rowsFor(entry,contentWidth,now,t))history.push(row);
      if(showDetails&&entry.details?.length)for(const detail of entry.details)
        for(const text of wrap(scrub(detail),Math.max(1,contentWidth-6)))history.push(['      '+text,'plain']);
    }
    if(stillStable)stableHistoryRows=history.length;
  }
  const tail=[...hints,...footer];
  const cursorInTail=picker?pickerRow:Math.min(Math.max(0,tail.length-1),hints.length+(frameBox?1:0)+(index-first));
  return {w,h,contentWidth,compact:false,top,history,stableHistoryRows,hints,footer,tail,
    cursorInTail,column:Math.min(w,picker?pickerColumn:col),suggestions,suggestionStart:nextSuggestionStart,suggestionPageSize,hasWelcome,frameBox};
}

// Returns the text plane, style metadata, and cursor without control sequences.
export function renderDarwinFrame(options={}){
  const {offset=0,language,header={}}=options;
  const t=uiText(language??header.language);
  const layout=buildDarwinLayout(options);
  const {w,h,contentWidth,compact,top,history,hints,footer,tail,cursorInTail,column,suggestions}=layout;
  if(compact){
    return {lines:tail.map(([text])=>clip(text,contentWidth)),styles:tail.map(([,style])=>style),
      styleEnds:tail.map(([,,end])=>end),row:cursorInTail+1,column,maxOffset:0,suggestions};
  }
  const bodyHeight=Math.max(0,h-top.length-hints.length-footer.length);
  const maxOffset=Math.max(0,history.length-bodyHeight);
  const boundedOffset=Math.min(maxOffset,Math.max(0,offset));
  const end=history.length-boundedOffset;
  const recent=history.slice(Math.max(0,end-bodyHeight),end);
  if(boundedOffset&&bodyHeight>1)recent[bodyHeight-1]=[clip(t.scrollbackHint,contentWidth),'muted'];
  // Keep the transcript under the header and pad the middle, never the prompt.
  const body=Array.from({length:bodyHeight},(_,i)=>recent[i]??['','plain']);
  const paintedRows=[...top,...body,...hints,...footer];
  return {lines:paintedRows.map(([text])=>clip(text,contentWidth)),styles:paintedRows.map(([,style])=>style),
    styleEnds:paintedRows.map(([,,end])=>end),iconTones:paintedRows.map(([,,,tone])=>tone),
    row:Math.min(h,top.length+bodyHeight+cursorInTail+1),
    column,maxOffset,suggestions};
}

export function createDarwinTui({input=process.stdin,output=process.stdout,commands=[],files,env=process.env,language=DEFAULT_LANGUAGE}={}){
  const color=!env.NO_COLOR;
  const background=Number(String(env.COLORFGBG??'').split(';').at(-1));
  const light=background===7||background===15||background>=244&&background<=255;
  const ansiStyle=light?lightStyle:darkStyle;
  const userAccent=ansiStyle.user.split(';',3).join(';')+';'+ansiStyle.accent;
  let lang=normalizeLanguage(language)??DEFAULT_LANGUAGE;
  let commandList=commands;
  const textOf=()=>uiText(lang);
  let header={},draft=[],caret=0,closed=false,pending=null;
  let streamTimer,spinnerTimer,activitySince;
  const views=new Map();
  let activeView='main',agentNav=-1;
  function getView(id){
    if(!views.has(id))views.set(id,{entries:[],entryLength:0,stream:null,streamText:'',streamCR:false,offset:0,history:[],activity:null,steps:[],stepsActivity:'',stepsSince:undefined,dirty:false});
    return views.get(id);
  }
  const main=getView('main');
  let historyIndex=-1,historyDraft;
  let buffered='',pasting=false,pasted='',discardPaste=false,frame={maxOffset:0},escapeTimer;
  let mounted=false,renderedViewId=null,renderedColumns=0,renderedRows=0,renderedShowDetails=false,renderedOffsetMode=false,renderedTop='';
  let committedRows=0,liveRows=[],cursorRow=0,cursorCol=1,forceRedraw=false;
  const wasRaw=Boolean(input.isRaw), wasFlowing=input.readableFlowing===true, decoder=new StringDecoder('utf8');
  const interrupts=new Set(),eofs=new Set(),cycles=new Set(),steers=new Set(),selectAgents=new Set();
  let suggestionsHidden=false,showDetails=false;
  let menu=null,suggestionIndex=0,suggestionStart=0,suggestionPageSize=6,menuDraft,menuCaret;
  const inputKind=()=>pending?.kind??(main.entries.length||header.streaming===true||header.modelPending===true||header.thinking===true||
    /^(?:Running|Working|运行中|处理中|思考中)/i.test(header.state)?'busy':undefined);
  function refreshMenu(){
    const text=(pending?.kind==='compose'||inputKind()==='busy')&&!suggestionsHidden&&(output.rows||24)>=5?draft.join(''):'';
    if(text===menuDraft&&caret===menuCaret)return;
    menuDraft=text;menuCaret=caret;
    const next=text?completions(draft.slice(0,caret).join(''),draft.slice(caret).join(''),commandList,files,textOf()):null;
    if(next?.matches.length!==menu?.matches.length||Boolean(next?.replace)!==Boolean(menu?.replace)||
      next?.matches.some(({name},i)=>name!==menu.matches[i].name)){suggestionIndex=0;suggestionStart=0;}
    menu=next;
  }
  function styleRow(spec,contentWidth){
    const text=clip(spec[0],contentWidth), style=spec[1], end=spec[2], iconTone=spec[3], spans=spec[4];
    if(!color)return text;
    if(spans){
      let out='', used=0, runSgr='', runText='';
      const base=style==='heading'?ansiStyle.heading:style==='quote'?ansiStyle.quote:style==='table'?ansiStyle.table:'';
      const flush=()=>{
        if(!runText)return;
        out+=runSgr?CSI+runSgr+runText+resetStyle:runText;
        runText='';
      };
      for(const seg of spans){
        if(used>=contentWidth)break;
        let part='';
        for(const unit of clusters(seg.text)){
          const n=width(unit);
          if(used+n>contentWidth)break;
          used+=n;part+=unit;
        }
        if(!part)continue;
        const sgr=seg.kind==='outer'?'':seg.kind==='heading'?ansiStyle.heading:seg.kind==='bold'?(style==='heading'?ansiStyle.heading:'1m'):
          seg.kind==='boldWarn'?'1;'+ansiStyle.warn:seg.kind==='added'?ansiStyle.added:seg.kind==='danger'?ansiStyle.danger:
          seg.kind==='warn'?ansiStyle.warn:seg.kind==='activity'?ansiStyle.activity:seg.kind==='accent'?ansiStyle.accent:
          seg.kind==='rule'?ansiStyle.rule:seg.kind==='code'?ansiStyle.code:seg.kind==='link'?ansiStyle.link:seg.kind==='strike'?'9m':
          seg.kind==='table'?ansiStyle.table:seg.kind==='muted'?ansiStyle.muted:base;
        if(sgr!==runSgr){flush();runSgr=sgr;}
        runText+=part;
      }
      flush();
      return out;
    }
    if(style==='logo'){
      const logoRow=logo[end];
      if(!logoRow)return text;
      const info=text.slice(logoGutter);
      return '  '+logoRow.colored+'   '+(info?CSI+ansiStyle[end===0?'accent':'muted']+info+resetStyle:'');
    }
    if(style==='slashDraft'){
      const match=slashToken.exec(text);
      return match?match[1]+CSI+ansiStyle.accent+match[2]+resetStyle+text.slice(match[0].length):text;
    }
    if(style==='markdown'){
      return text.replace(/(?<![\\*])\*\*(?!\*)(.+?)(?<![\\*])\*\*(?!\*)|(?<![\\`])`(?!`)([^`]+)(?<!\\)`(?!`)/g,
        (_,bold,code)=>CSI+(bold===undefined?ansiStyle.code:'1m')+(bold??code)+resetStyle);
    }
    if(iconTone){
      const prefix=text.slice(0,2), icon=text.slice(2,3), label=text.slice(3,end), meta=text.slice(end);
      return (prefix.startsWith('❯')?CSI+ansiStyle.accent+prefix+resetStyle:prefix)+
        CSI+ansiStyle[iconTone]+icon+resetStyle+CSI+ansiStyle[style]+label+resetStyle+
        (meta?CSI+ansiStyle.muted+meta+resetStyle:'');
    }
    if(text&&(ansiStyle[style]||style==='plain'&&end!==undefined)){
      if(style==='user'){
        const padding=' '.repeat(Math.max(0,contentWidth-cells(text)));
        const match=slashToken.exec(text);
        const body=match?match[1]+CSI+userAccent+match[2]+CSI+'22;'+ansiStyle.user+text.slice(match[0].length):text;
        return CSI+ansiStyle.user+body+padding+resetStyle;
      }
      if(end===undefined||style==='muted')return CSI+ansiStyle[style]+text+resetStyle;
      const head=text.slice(0,end), tail=text.slice(end);
      return (style==='plain'?head:head?CSI+ansiStyle[style]+head+resetStyle:'')+
        (tail?CSI+ansiStyle.muted+tail+resetStyle:'');
    }
    return text;
  }
  function flushStream(view){
    const {stream,streamText,entries}=view;
    if(!stream||stream.text===streamText)return;
    const anchored=view.offset>0&&stream===entries.at(-1);
    const width=Math.min(360,Math.max(2,output.columns||80))-1;
    const before=anchored?rowsFor(stream,width).length:0;
    view.entryLength+=streamText.length-stream.weight;
    stream.text=streamText;stream.weight=streamText.length;
    if(anchored)view.offset+=rowsFor(stream,width).length-before;
    trimEntries(view);
  }
  function paint(){
    if(closed)return;
    clearTimeout(streamTimer);streamTimer=undefined;
    for(const view of views.values())flushStream(view);
    const active=header.thinking===true||header.modelPending===true||header.streaming===true;
    if(active)activitySince??=Date.now();
    else activitySince=undefined;
    const runningAgent=Array.isArray(header.agents)&&header.agents.some(agent=>agent.status==='running');
    const runningStep=[...views.values()].some(view=>view.steps?.some(step=>step.status==='in_progress'));
    if(active||runningAgent||runningStep||[...views.values()].some(view=>view.activity?.status==='running'||view.entries.some(entry=>entry.tool?.status==='running'))){
      spinnerTimer??=setInterval(paint,spinnerMs).unref();
    }else if(spinnerTimer){clearInterval(spinnerTimer);spinnerTimer=undefined;}
    refreshMenu();
    const shownViewId=agentNav>=0?header.agents?.[agentNav]?.id??activeView:activeView;
    const view=getView(shownViewId);
    const layout=buildDarwinLayout({columns:output.columns,rows:output.rows,language:lang,
      header:shownViewId===activeView?header:{...header,activeAgentId:shownViewId},entries:view.entries,showDetails,
      kind:inputKind(),draft,caret,menu,suggestionIndex,suggestionStart,activitySince,agentNav,activity:view.activity,
      steps:view.steps,stepsActivity:view.stepsActivity,stepsSince:view.stepsSince,
      picker:pending?.kind==='pick'?pending:undefined,stream:view.stream});
    if(layout.suggestionStart!==undefined)suggestionStart=layout.suggestionStart;
    if(layout.suggestionPageSize!==undefined)suggestionPageSize=layout.suggestionPageSize;
    const {w,h,contentWidth,compact,top,history,stableHistoryRows,tail,cursorInTail,column}=layout;
    const hasEntries=!compact&&view.entries.length>0;
    const allHistory=hasEntries?[...top,...history]:[];
    const maxLiveHistory=compact?0:Math.max(0,h-tail.length);
    const maxOffset=compact?0:Math.max(0,history.length-Math.max(0,h-top.length-tail.length));
    frame={maxOffset,suggestions:layout.suggestions};
    view.offset=Math.min(view.offset,maxOffset);
    const offsetMode=!compact&&view.offset>0;
    const hideCursor=pending?.kind==='pick'&&!pending.searchable;

    if(offsetMode){
      const bodyHeight=Math.max(0,h-top.length-tail.length);
      const end=history.length-view.offset;
      const recent=history.slice(Math.max(0,end-bodyHeight),end);
      if(bodyHeight>1&&recent.length)recent[recent.length-1]=[clip(textOf().scrollbackHint,contentWidth),'muted'];
      const body=Array.from({length:bodyHeight},(_,i)=>recent[i]??['','plain']);
      const rows=[...top,...body,...tail];
      const rendered=rows.map(spec=>styleRow(spec,contentWidth));
      const targetRow=Math.min(h-1,top.length+bodyHeight+cursorInTail);
      let out=CSI+'2J'+CSI+'H';
      for(let i=0;i<rendered.length;i++)out+=rendered[i]+CSI+'K'+(i<rendered.length-1?'\r\n':'');
      out+=CSI+'J';
      const up=(rendered.length-1)-targetRow;
      out+=(up>0?CSI+up+'A':'')+'\r'+(column>1?CSI+(column-1)+'C':'');
      output.write(SYNC_START+CSI+'?25l'+out+(hideCursor?'':CSI+'?25h')+SYNC_END);
      mounted=true;renderedViewId=shownViewId;renderedColumns=w;renderedRows=h;renderedShowDetails=showDetails;
      renderedOffsetMode=true;liveRows=rendered;cursorRow=targetRow;cursorCol=column;
      return;
    }

    const topText=hasEntries?top.map(([text])=>text).join('\n'):'';
    const viewSwitched=mounted&&renderedViewId!==shownViewId;
    const sizeChanged=mounted&&(renderedColumns!==w||renderedRows!==h);
    const detailsChanged=mounted&&renderedShowDetails!==showDetails;
    const offsetExited=mounted&&renderedOffsetMode;
    const underflow=mounted&&committedRows>allHistory.length;
    const topChanged=mounted&&committedRows>0&&renderedTop!==topText;
    const fullRedraw=viewSwitched||sizeChanged||detailsChanged||offsetExited||underflow||topChanged||view.dirty||forceRedraw;

    const stableLimit=hasEntries?top.length+stableHistoryRows:0;
    const overflowLimit=hasEntries?Math.max(0,allHistory.length-maxLiveHistory):0;
    const baseCommitted=fullRedraw?0:committedRows;
    const commitTarget=hasEntries?Math.min(allHistory.length,Math.max(baseCommitted,stableLimit,overflowLimit)):0;
    const uncommittedHistory=hasEntries?allHistory.slice(commitTarget):
      (!compact&&top.length+tail.length<=h?top:[]);
    const newLiveSpec=[...uncommittedHistory,...tail].slice(-h);
    const newLiveRendered=newLiveSpec.map(spec=>styleRow(spec,contentWidth));
    const tailOffset=Math.max(0,newLiveRendered.length-tail.length);
    const targetRow=Math.min(Math.max(0,newLiveRendered.length-1),tailOffset+cursorInTail);

    const sameLive=!fullRedraw&&mounted&&commitTarget===committedRows&&newLiveRendered.length===liveRows.length&&
      targetRow===cursorRow&&column===cursorCol&&newLiveRendered.every((line,i)=>line===liveRows[i]);
    if(sameLive){renderedRows=h;return;}

    let out='';
    if(!fullRedraw&&mounted&&commitTarget===committedRows&&newLiveRendered.length===liveRows.length){
      let firstDiff=-1,lastDiff=-1;
      for(let i=0;i<newLiveRendered.length;i++){
        if(newLiveRendered[i]!==liveRows[i]){if(firstDiff<0)firstDiff=i;lastDiff=i;}
      }
      if(firstDiff<0){
        const dy=targetRow-cursorRow;
        out+=(dy<0?CSI+(-dy)+'A':dy>0?CSI+dy+'B':'')+'\r'+(column>1?CSI+(column-1)+'C':'');
      }else{
        const toStart=firstDiff-cursorRow;
        out+=(toStart<0?CSI+(-toStart)+'A':toStart>0?CSI+toStart+'B':'')+'\r';
        for(let i=firstDiff;i<=lastDiff;i++)out+=newLiveRendered[i]+CSI+'K'+(i<lastDiff?'\r\n':'');
        const toTarget=targetRow-lastDiff;
        out+=(toTarget<0?CSI+(-toTarget)+'A':toTarget>0?CSI+toTarget+'B':'')+'\r'+(column>1?CSI+(column-1)+'C':'');
      }
    }else{
      if(fullRedraw){
        out+=CSI+'2J'+CSI+'3J'+CSI+'H';
        committedRows=0;liveRows=[];cursorRow=0;view.dirty=false;forceRedraw=false;
      }else if(mounted){
        out+='\r'+(cursorRow>0?CSI+cursorRow+'A':'');
      }else{
        view.dirty=false;forceRedraw=false;
      }
      if(commitTarget>committedRows){
        for(let i=committedRows;i<commitTarget;i++)out+=styleRow(allHistory[i],contentWidth)+CSI+'K\r\n';
        committedRows=commitTarget;
      }
      for(let i=0;i<newLiveRendered.length;i++){
        out+=newLiveRendered[i]+CSI+'K'+(i<newLiveRendered.length-1?'\r\n':'');
      }
      out+=CSI+'J';
      const up=(newLiveRendered.length-1)-targetRow;
      out+=(up>0?CSI+up+'A':'')+'\r'+(column>1?CSI+(column-1)+'C':'');
    }
    output.write(SYNC_START+CSI+'?25l'+out+(hideCursor?'':CSI+'?25h')+SYNC_END);
    mounted=true;renderedViewId=shownViewId;renderedColumns=w;renderedRows=h;renderedShowDetails=showDetails;
    renderedOffsetMode=false;renderedTop=topText;liveRows=newLiveRendered;cursorRow=targetRow;cursorCol=column;
  }
  function append(text,{tone='notice',details=[],view='main',meta,attachments}={},tool,{deferPaint=false}={}){
    const transcript=getView(view), {entries}=transcript;
    const body=scrub(text);
    const display=body.length>displayLimit?body.slice(0,displayLimit)+textOf().truncation:body;
    const entry={text:display,tone,tool,meta,attachments,details:Array.isArray(details)?details.slice(0,12).map(text=>scrub(text).slice(0,1500)):[]};
    entry.weight=display.length+entry.details.reduce((total,detail)=>total+detail.length,0);
    const previous=tool&&entries.find(entry=>entry.tool&&entry.tool.id===tool.id);
    if(previous){
      tool.startedAt=previous.tool.startedAt;
      if(previous.tool.status!=='running'&&tool.status!=='running')tool.finishedAt=previous.tool.finishedAt;
      if(previous.tool.status!=='running')transcript.dirty=true;
      else if(mounted&&renderedViewId===view){
        const width=Math.min(360,Math.max(2,renderedColumns||output.columns||80))-1;
        let row=1;
        for(let i=0;i<entries.length;i++){
          if(entries[i]===previous)break;
          if(i&&(entries[i].tone!=='tool'||entries[i-1].tone!=='tool'))row++;
          row+=rowsFor(entries[i],width).length;
          if(renderedShowDetails&&entries[i].details?.length)for(const detail of entries[i].details)
            row+=wrap(scrub(detail),Math.max(1,width-6)).length;
        }
        if(row<committedRows)transcript.dirty=true;
      }
      transcript.entryLength-=previous.weight;
      Object.assign(previous,entry);
    }else{
      if(transcript.offset>0){
        const gap=tone==='tool'&&entries.at(-1)?.tone==='tool'?0:1;
        transcript.offset+=gap+rowsFor(entry,Math.min(360,Math.max(2,output.columns||80))-1).length;
      }
      entries.push(entry);
    }
    transcript.entryLength+=entry.weight;
    trimEntries(transcript);
    if(!deferPaint)paint();
    return previous||entry;
  }
  function upsertTool(id,{status='running',label,summary='',preview='',details=[],view='main'}){
    const now=Date.now();
    const cleanLabel=line(label), cleanSummary=line(summary);
    append(cleanLabel+(cleanSummary?'  '+cleanSummary:''),{tone:'tool',details,view},{id,status,label:cleanLabel,summary:cleanSummary,preview:line(preview),startedAt:now,finishedAt:now});
  }
  function appendThinking({durationMs,tokens,text='',view='main'}={}){
    const body=scrub(text).trim();
    const details=body?body.split('\n').reduce((acc,row)=>{
      if(!acc.length||acc.at(-1).length+row.length>1400)acc.push(row);
      else acc[acc.length-1]+='\n'+row;
      return acc;
    },[]):[];
    return append('',{tone:'thinking',meta:{durationMs,tokens},details,view});
  }
  function appendAttachments(attachments,{view='main',visionModel,note,extraDetails}={}){
    const list=Array.isArray(attachments)?attachments.filter(Boolean):[];
    if(!list.length)return null;
    const details=list.map((item,i)=>{
      const name=line(typeof item==='string'?item:item.name||item.path||'attachment');
      const info=typeof item==='string'?'':[item.mimeType,item.bytes!=null?formatBytes(item.bytes):''].filter(Boolean).join(' · ');
      return `${i+1}. ${name}${info?`  (${info})`:''}`;
    });
    if(Array.isArray(extraDetails)){
      for(const extra of extraDetails){
        if(typeof extra==='string'&&extra.trim())details.push(extra.trim());
      }
    }
    const meta=visionModel||note?{...(visionModel?{visionModel}:{}),...(note?{note}:{})}:undefined;
    return append('',{tone:'attachment',attachments:list,details,meta,view});
  }
  function setSteps(steps,{view='main',activity}={}){
    const target=getView(view);
    const normalized=Array.isArray(steps)?steps.filter(s=>s&&typeof s.title==='string'&&s.title.trim()).slice(0,12).map(s=>({
      title:line(s.title).trim(),
      status:['pending','in_progress','done','skipped','failed'].includes(s.status)?s.status:'pending',
    })):[];
    target.steps=normalized;
    if(activity!==undefined)target.stepsActivity=line(activity);
    if(normalized.some(s=>s.status==='in_progress'))target.stepsSince??=Date.now();
    else target.stepsSince=undefined;
    paint();
  }
  function setStepsActivity(activity,{view='main'}={}){
    const target=getView(view);
    const next=line(activity);
    if(target.stepsActivity===next)return;
    target.stepsActivity=next;
    if(target.steps.length)paint();
  }
  function setActivity(activity,{view='main'}={}){
    getView(view).activity=activity;
    paint();
  }
  function trimEntries(view){
    const {entries}=view;
    while(entries.length>200||view.entryLength>240_000){
      const entry=entries.shift();
      view.entryLength-=entry.weight;
      if(entry===view.stream)view.stream=null;
      if(mounted&&views.get(renderedViewId)===view&&committedRows>1){
        if(!renderedShowDetails&&(entry.tone==='tool'||entry.tone==='thinking'||entry.tone==='attachment')){
          view.dirty=true;
          continue;
        }
        const width=Math.min(360,Math.max(2,renderedColumns||output.columns||80))-1;
        let removed=rowsFor(entry,width).length;
        if(renderedShowDetails&&entry.details?.length)for(const detail of entry.details)
          removed+=wrap(scrub(detail),Math.max(1,width-6)).length;
        if(entries.length&&(entries[0].tone!=='tool'||entry.tone!=='tool'))removed++;
        if(committedRows-removed>=1)committedRows-=removed;
        else view.dirty=true;
      }
    }
  }
  function streamStart({tone='assistant',prefix='',view='main'}={}){
    const transcript=getView(view);
    if(view==='main')header.streaming=true;
    const entry=append(prefix,{tone,view},undefined,{deferPaint:true});
    transcript.stream=entry;
    transcript.streamText=entry.text;
    transcript.streamCR=String(prefix).endsWith('\r');
    paint();
  }
  function streamDelta(chunk,{view='main'}={}){
    if(closed)return;
    const transcript=getView(view);
    if(!transcript.stream)streamStart({view});
    if(transcript.streamText.length>displayLimit)return;
    const text=String(chunk??'');
    if(!text)return;
    const body=transcript.streamText+scrub(transcript.streamCR&&text.startsWith('\n')?text.slice(1):text);
    transcript.streamCR=text.endsWith('\r');
    transcript.streamText=body.length>displayLimit?body.slice(0,displayLimit)+textOf().truncation:body;
    streamTimer??=setTimeout(paint,16);
  }
  function streamEnd({view='main',redraw=false}={}){
    const transcript=getView(view);
    if(view==='main')header.streaming=false;
    flushStream(transcript);
    transcript.stream=null;transcript.streamText='';transcript.streamCR=false;
    // SDK diagnostics on stderr can overwrite rows outside the incremental frame.
    if(redraw)forceRedraw=true;
    paint();
  }
  function setActiveView(viewId){
    getView(viewId);
    activeView=viewId;header.activeAgentId=viewId;agentNav=-1;
    historyIndex=-1;historyDraft=undefined;
    paint();
  }
  function remember(text){
    const {history}=views.get(activeView);
    if(!text.trim()||history.at(-1)===text)return;
    history.push(text);
    if(history.length>100)history.shift();
  }
  function settle(value){
    if(!pending)return;
    const {resolve,signal,abort,savedDraft}=pending;
    signal?.removeEventListener('abort',abort);
    pending=null;views.get(activeView).offset=0;suggestionsHidden=false;
    if(savedDraft)[draft,caret]=savedDraft;
    else{draft=[];caret=0;historyIndex=-1;historyDraft=undefined;}
    paint();
    resolve(value);
  }
  function insert(text){
    suggestionsHidden=false;agentNav=-1;
    const usable=clusters(scrub(text).slice(0,10000));
    const capacity=Math.max(0,10000-draft.length);
    const added=usable.slice(0,capacity).join('');
    const prefix=draft.slice(0,caret).join('')+added;
    const suffix=draft.slice(caret).join('');
    caret=clusters(prefix).length;
    draft=clusters(prefix+suffix);
  }
  function toggleDetails(){
    if(pending&&pending.kind!=='compose')return;
    showDetails=!showDetails;views.get(activeView).offset=0;paint();
  }
  const lineStart=()=>caret?draft.lastIndexOf('\n',caret-1)+1:0;
  const lineEnd=()=>{const end=draft.indexOf('\n',caret);return end<0?draft.length:end;};
  function vertical(direction){
    const start=lineStart(),end=lineEnd(),column=caret-start;
    if(direction<0&&start>0){
      const previous=start-1;
      caret=Math.min(previous,(previous>0?draft.lastIndexOf('\n',previous-1)+1:0)+column);
      return;
    }
    if(direction>0&&end<draft.length){
      caret=end+1;
      caret=Math.min(lineEnd(),caret+column);
      return;
    }
    const {history}=views.get(activeView);
    const index=historyIndex<0?history.length:historyIndex;
    const next=index+direction;
    if(next<0||next>history.length||(historyIndex<0&&draft.includes('\n')))return;
    if(next===history.length){
      [draft,caret]=historyDraft;historyDraft=undefined;historyIndex=-1;
    }else{
      if(historyIndex<0)historyDraft=[draft,caret];
      historyIndex=next;draft=clusters(history[next]);caret=draft.length;
    }
    suggestionsHidden=false;
  }
  function key(token,{arrowBurst=false}={}){
    const kind=inputKind(), busy=kind==='busy', composing=busy||kind==='compose';
    const view=views.get(activeView);
    if(token==='\x0f'){toggleDetails();return;}
    if(token==='\x03'){
      if(kind==='pick'){settle(null);return;}
      if(composing&&draft.length){draft=[];caret=0;historyIndex=-1;historyDraft=undefined;return;}
      for(const call of interrupts)call('ctrl-c');
      settle(null);
      return;
    }
    if(token==='\x1b'){
      if(agentNav>=0){agentNav=-1;return;}
      if(composing&&menu){suggestionsHidden=true;return;}
      if(composing&&activeView!=='main'&&!draft.length&&Array.isArray(header.agents)&&header.agents.length>1){
        agentNav=Math.max(0,header.agents.findIndex(agent=>agent.id===activeView));
        return;
      }
      if(pending&&pending.kind!=='compose')settle(null);
      else if(pending?.kind==='compose'){suggestionsHidden=true;}
      else if(!draft.length)for(const call of interrupts)call('escape');
      return;
    }
    if(token==='\x04'&&!draft.length){
      for(const call of eofs)call();
      settle(null);
      return;
    }
    if(token===CSI+'5~'||token===CSI+'6~'){
      if(kind==='pick'){
        const dir=token===CSI+'5~'?-1:1;
        pending.selected=Math.max(0,Math.min(pending.selected+dir*8,Math.max(0,pending.choices.length-1)));
        return;
      }
      if(composing){
        refreshMenu();
        if(menu&&menu.matches.length>1){
          const step=Math.max(1,suggestionPageSize);
          const dir=token===CSI+'5~'?-1:1;
          suggestionIndex=Math.max(0,Math.min(suggestionIndex+dir*step,menu.matches.length-1));
          suggestionStart=Math.max(0,Math.min(suggestionStart+dir*step,Math.max(0,menu.matches.length-step)));
          return;
        }
      }
      const delta=Math.max(1,(output.rows||24)-9);
      view.offset=token===CSI+'5~'?Math.min(frame.maxOffset,view.offset+delta):Math.max(0,view.offset-delta);
      return;
    }
    const wheel=/^\x1b\[<(64|65);\d+;\d+M$/.exec(token);
    if(wheel){view.offset=Math.max(0,Math.min(frame.maxOffset,view.offset+(wheel[1]==='64'?3:-3)));return;}
    if(!pending&&!busy)return;
    if(kind==='pick'){
      if(token===CSI+'A')pending.selected=Math.max(0,pending.selected-1);
      else if(token===CSI+'B')pending.selected=Math.max(0,Math.min(pending.selected+1,Math.max(0,pending.choices.length-1)));
      else if(pending.multi&&token===' '){
        const item=pending.choices[pending.selected];
        if(item){
          if(pending.checked.has(item.value))pending.checked.delete(item.value);
          else pending.checked.add(item.value);
          pending.onChange?.(pending.items.filter(it=>pending.checked.has(it.value)).map(it=>it.value));
        }
      }else if(token==='\r'){
        if(pending.multi){
          settle(pending.items.filter(it=>pending.checked.has(it.value)).map(it=>it.value));
        }else{
          const item=pending.choices[pending.selected];
          if(item)settle(item.value);
        }
      }else if(pending.searchable){
        if(token==='\x7f'||token==='\b')pending.query=clusters(pending.query).slice(0,-1).join('');
        else if(!/[\u0000-\u001f\u007f-\u009f]/u.test(token))pending.query=(pending.query+scrub(token)).slice(0,10000);
        else return;
        const q=pending.query.trim().toLowerCase();
        pending.choices=pending.items
          .filter(({label,description,searchText})=>fuzzy(pending.query,`${label} ${description??''} ${searchText??''}`))
          .sort((a,b)=>{
            if(!q)return 0;
            const rank=it=>{
              const lbl=String(it.label??'').toLowerCase();
              const extra=`${it.description??''} ${it.searchText??''}`.toLowerCase();
              if(lbl.includes(q))return 0;
              if(fuzzy(q,lbl))return 1;
              if(extra.includes(q))return 2;
              return 3;
            };
            return rank(a)-rank(b);
          });
        pending.selected=0;
      }else if(!pending.multi&&clusters(token).length===1){
        const item=pending.items.find(({key})=>key?.toLowerCase()===token.toLowerCase());
        if(item)settle(item.value);
      }
      return;
    }
    let submitted;
    if(composing){
      refreshMenu();
      if(token==='\x07'&&Array.isArray(header.agents)&&header.agents.length>1){
        if(agentNav>=0){agentNav=-1;}
        else{suggestionsHidden=true;agentNav=Math.max(0,header.agents.findIndex(agent=>agent.id===(header.activeAgentId||'main')));}
        return;
      }
      if(agentNav>=0){
        if(token===CSI+'A'){
          if(agentNav>0)agentNav--;
          else if(activeView==='main')agentNav=-1;
          return;
        }
        if(token===CSI+'B'){agentNav=Math.min(header.agents.length-1,agentNav+1);return;}
        if(token==='\r'){
          const target=header.agents[agentNav];
          agentNav=-1;
          for(const select of selectAgents)select(target.id);
          return;
        }
      }else if(!arrowBurst&&token===CSI+'B'&&activeView==='main'&&!menu&&!draft.length&&historyIndex<0){
        const shown=visibleAgents(header,-1);
        if(shown.length>1){
          const targetIndex=header.agents.findIndex(agent=>agent.id===shown[1].id);
          agentNav=targetIndex>=0?targetIndex:1;
          suggestionsHidden=true;
          return;
        }
      }
      if(menu&&(token===CSI+'A'||token===CSI+'B')){
        suggestionIndex=Math.max(0,Math.min(suggestionIndex+(token===CSI+'A'?-1:1),menu.matches.length-1));return;
      }
      // Submit the removed /mode as typed instead of turning it into /model.
      if(menu&&(token==='\t'||token==='\r'&&draft.join('')!=='/mode')){
        const choice=menu.matches[suggestionIndex];
        if(menu.replace){
          draft.splice(caret-menu.replace,menu.replace+(draft[caret]===' '?1:0));caret-=menu.replace;
          insert('@'+choice.name+' ');return;
        }
        if(token==='\t'||choice.takesArg){draft=clusters(choice.name+' ');caret=draft.length;return;}
        submitted=choice.name;
      }
    }
    if(token===CSI+'Z'){
      if(kind==='compose'&&!menu&&header.canCyclePermission===true)
        for(const call of cycles)call();
      return;
    }
    if(token==='\r'){
      const text=submitted??draft.join('');
      if(busy){
        if(!steers.size)return;
        if(!text.trim()){
          if(Array.isArray(header.queued)&&header.queued.length>0)for(const entry of steers)entry.callback('');
          return;
        }
        remember(text);draft=[];caret=0;historyIndex=-1;historyDraft=undefined;view.offset=0;
        if([...steers].some(entry=>entry.echo))append(text,{tone:'user'});
        for(const entry of steers)entry.callback(text);
      }else{
        if(composing){
          remember(text);
          if(pending.echo&&text.trim()&&activeView==='main')append(text,{tone:'user'},undefined,{deferPaint:true});
        }
        settle(text);
      }
    }else if(token==='\n'){
      if(composing)insert('\n');
    }else if(token==='\x7f'||token==='\b'){
      if(caret)draft.splice(--caret,1);
    }else if(token===CSI+'3~'||token==='\x04'){
      draft.splice(caret,1);
    }else if(token==='\x17'){
      let start=caret;
      while(start>0&&/^\s/u.test(draft[start-1]))start--;
      while(start>0&&!/^\s/u.test(draft[start-1]))start--;
      draft.splice(start,caret-start);caret=start;
    }else if(token==='\x15'){
      const start=lineStart();draft.splice(start,caret-start);caret=start;
    }else if(token==='\x0b')draft.splice(caret,lineEnd()-caret);
    else if(composing&&(token===CSI+'A'||token===CSI+'B'))vertical(token===CSI+'A'?-1:1);
    else if(token===CSI+'D')caret=Math.max(0,caret-1);
    else if(token===CSI+'C')caret=Math.min(draft.length,caret+1);
    else if([CSI+'H',CSI+'1~','\x1bOH','\x01'].includes(token))caret=0;
    else if([CSI+'F',CSI+'4~','\x1bOF','\x05'].includes(token))caret=draft.length;
    else if(!token.startsWith('\x1b')&&!/[\u0000-\u001f\u007f-\u009f]/u.test(token))insert(token);
  }
  function onData(chunk){
    if(closed)return;
    clearTimeout(escapeTimer);
    buffered+=typeof chunk==='string'?chunk:decoder.write(chunk);
    const arrowBurst=/(?:\x1b\[[AB]){2,}/.test(buffered);
    const picking=pending?.kind==='pick';
    while(buffered.length){
      // A choice must not send any remaining keystrokes into the restored draft.
      if(picking&&!pending){buffered='';break;}
      if(pasting){
        const end=buffered.indexOf(pasteEnd);
        if(end<0){
          // retain suffix to recognize split end marker, even past input cap
          const count=Math.max(0,buffered.length-(pasteEnd.length-1));
          if(!discardPaste)pasted=(pasted+buffered.slice(0,count)).slice(0,10000);
          buffered=buffered.slice(count);break;
        }
        if(!discardPaste&&['compose','busy'].includes(inputKind()))insert((pasted+buffered.slice(0,end)).slice(0,10000));
        // Keystrokes in the paste packet are untrusted; do not allow a
        // pasted delimiter plus Enter or Shift+Tab to escape into the UI.
        buffered='';pasting=false;pasted='';continue;
      }
      if(buffered.startsWith(pasteStart)){
        buffered=buffered.slice(pasteStart.length);pasting=true;discardPaste=!['compose','busy'].includes(inputKind());continue;
      }
      if(buffered[0]==='\x1b'){
        if(buffered==='\x1b'){
          escapeTimer=setTimeout(()=>{buffered='';key('\x1b');paint();},30);
          escapeTimer.unref?.();
          break;
        }
        if(pasteStart.startsWith(buffered))break;
        const seq=/^\x1b(?:\[[0-?]*[ -/]*[@-~]|O[@-~])/.exec(buffered)?.[0];
        if(seq){buffered=buffered.slice(seq.length);key(seq,{arrowBurst});continue;}
        if((buffered.startsWith(CSI)||buffered.startsWith('\x1bO'))&&buffered.length<64&&/^\x1b(?:\[[0-?]*[ -/]*|O)$/.test(buffered))break;
        buffered=buffered.slice(Math.min(2,buffered.length));continue;
      }
      const run=/^[^\x00-\x1f\x7f-\x9f]+/u.exec(buffered)?.[0];
      if(run){buffered=buffered.slice(run.length);key(run);continue;}
      const char=buffered[0];buffered=buffered.slice(1);key(char);
    }
    paint();
  }
  const onResize=()=>paint();
  const onEnd=()=>{for(const call of eofs)call();settle(null);};
  function close(){
    if(closed)return;
    closed=true;clearTimeout(escapeTimer);clearTimeout(streamTimer);clearInterval(spinnerTimer);settle(null);
    input.off('data',onData);input.off('end',onEnd);output.off('resize',onResize);
    try{input.setRawMode(wasRaw);}finally{
      if(!wasFlowing)input.pause();
      const down=mounted&&liveRows.length?Math.max(0,liveRows.length-1-cursorRow):0;
      output.write((mounted?(down>0?CSI+down+'B':'')+'\r\n':'')+STOP);
    }
  }
  try {
    input.setRawMode(true);
    output.write(START);
    input.on('data',onData);input.once('end',onEnd);output.on('resize',onResize);
    input.resume();paint();
  } catch(error){try{close();}catch{/* preserve initialization error */}throw error;}
  return {
    setHeader(next){
      const focusedId=agentNav>=0?header.agents?.[agentNav]?.id:null;
      header={...header,...next};
      if(Array.isArray(header.agents)&&header.agents.length>1){
        if(focusedId){
          const kept=header.agents.findIndex(agent=>agent.id===focusedId);
          agentNav=kept>=0?kept:Math.min(agentNav,header.agents.length-1);
        }else{
          agentNav=Math.min(agentNav,header.agents.length-1);
        }
      }else{
        agentNav=-1;
      }
      paint();
    },
    setLanguage(nextLang,nextCommands){
      const resolved=normalizeLanguage(nextLang);
      if(resolved)lang=resolved;
      if(Array.isArray(nextCommands))commandList=nextCommands;
      menuDraft=undefined;
      forceRedraw=true;
      paint();
    },
    append,upsertTool,appendThinking,appendAttachments,setSteps,setStepsActivity,setActivity,toggleDetails,streamStart,streamDelta,streamEnd,
    setActiveView,
    removeView(viewId){
      if(viewId==='main'||!views.delete(viewId))return;
      if(viewId===activeView)setActiveView('main');
      else paint();
    },
    clear({view='main'}={}){
      const transcript=getView(view);
      transcript.entries.length=0;transcript.entryLength=0;transcript.offset=0;transcript.stream=null;
      transcript.activity=null;transcript.steps=[];transcript.stepsActivity='';transcript.stepsSince=undefined;transcript.dirty=true;
      if(view===activeView)showDetails=false;
      streamEnd({view,redraw:view===activeView});
    },
    clearToolDetails(){
      const view=views.get(activeView);
      showDetails=false;view.dirty=true;
      for(const entry of view.entries)if(entry.details.length){
        view.entryLength-=entry.weight;
        entry.text=entry.text.replace(/ · Ctrl\+O (?:for details|查看详情)$/,'');
        entry.weight=entry.text.length;entry.details=[];
        view.entryLength+=entry.weight;
      }
      paint();
    },
    question(prompt,{signal,kind='compose',draft:initialDraft,echo=true}={}){
      if(closed||signal?.aborted)return Promise.resolve(null);
      if(pending)throw new Error('Darwin TUI is already waiting for input.');
      if(!['compose','approval','select'].includes(kind))throw new Error('Invalid Darwin TUI input mode.');
      return new Promise(resolve=>{
        const abort=()=>settle(null);
        pending={prompt,kind,signal,resolve,abort,echo:echo!==false};
        // A restored draft is display/edit state only. Never pre-fill approval or selection.
        if(kind!=='compose'){
          pending.savedDraft=[draft,caret];draft=[];caret=0;agentNav=-1;
        }else if(typeof initialDraft==='string'){
          draft=[];caret=0;historyIndex=-1;historyDraft=undefined;insert(initialDraft);
        }
        signal?.addEventListener('abort',abort,{once:true});
        views.get(activeView).offset=0;
        if(kind!=='compose'&&prompt)append(prompt,{tone:kind,view:activeView});
        else paint();
      });
    },
    pick({title,subtitle,items,searchable=true,multi=false,selectedValues,onChange,preview,signal}){
      if(closed||signal?.aborted)return Promise.resolve(null);
      if(pending)throw new Error('Darwin TUI is already waiting for input.');
      return new Promise(resolve=>{
        const abort=()=>settle(null);
        const previewText=Array.isArray(preview)?preview.join('\n'):preview;
        pending={kind:'pick',title,subtitle:subtitle?line(subtitle):'',items,choices:items,searchable,multi:Boolean(multi),
          checked:multi?new Set(selectedValues??[]):null,onChange:typeof onChange==='function'?onChange:null,query:'',selected:0,
          preview:previewText?scrub(previewText).split('\n').slice(0,6):[],signal,resolve,abort,savedDraft:[draft,caret]};
        draft=[];caret=0;agentNav=-1;views.get(activeView).offset=0;
        signal?.addEventListener('abort',abort,{once:true});
        paint();
      });
    },
    onInterrupt(callback){interrupts.add(callback);return ()=>interrupts.delete(callback);},
    onSteer(callback,{echo=true}={}){
      const entry={callback,echo:echo!==false};steers.add(entry);return ()=>steers.delete(entry);
    },
    onCyclePermission(callback){cycles.add(callback);return ()=>cycles.delete(callback);},
    onSelectAgent(callback){selectAgents.add(callback);return ()=>selectAgents.delete(callback);},
    onEof(callback){eofs.add(callback);return ()=>eofs.delete(callback);},
    close,
  };
}
