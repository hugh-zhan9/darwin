// Darwin's terminal presentation only. No filesystem, model, or permission actions.
import { StringDecoder } from 'node:string_decoder';

const CSI='\x1b[';
const START=CSI+'?7l'+CSI+'?2004h';
const STOP=CSI+'?2004l'+CSI+'?7h'+CSI+'?25h';
const pasteStart=CSI+'200~',pasteEnd=CSI+'201~';
const unsafe=/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu;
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
    typeof env.TERM==='string'&&env.TERM.length>0&&env.TERM!=='dumb'&&output.columns>=48&&output.rows>=12;
}

// Returns the text plane and cursor only, with no terminal control sequences.
// Treat everything belonging to the user/model/project as text, including ESC.
export function renderDarwinFrame({columns=80,rows=24,prompt='',kind='compose',draft=[],caret=draft.length,commands=[]}={}){
  const w=Math.min(280,Math.max(8,columns||80)),h=Math.min(120,Math.max(4,rows||24));
  const contentWidth=w-1;
  const active=kind==='approval'?'需确认':kind==='select'?'本机选择':kind==='busy'?'处理中':'输入';
  const normal=kind==='compose', dq=normal?'› ':kind==='busy'?'  ':'? ';
  const draftUnits=typeof draft==='string'?clusters(scrub(draft)):draft.map(scrub);
  const before=draftUnits.slice(0,caret).join(''), after=draftUnits.slice(caret).join('');
  const renderRange=contentWidth-cells(dq);
  const beforeRows=wrap(before,renderRange), all=wrap(before+after,renderRange);
  const atEnd=cells(beforeRows.at(-1))>=renderRange;
  if(atEnd) {
    beforeRows.push('');
    if(!all[beforeRows.length-1])all[beforeRows.length-1]='';
  }
  const index=beforeRows.length-1, col=cells(beforeRows.at(-1))+cells(dq)+1;
  const maxDraft=normal?Math.min(4,Math.max(1,h-3)):1;
  const first=Math.max(0,index-maxDraft+1);
  const draftLines=all.slice(first,first+maxDraft).map((value,i)=>(first+i===0?dq:' '.repeat(cells(dq)))+value);
  const suggestions=normal&&draftUnits[0]==='/'&&!after&&/^[\w/.-]+$/.test(before)?
    commands.filter(command=>command.startsWith(before)).slice(0,5):[];
  const hint=clip(suggestions.length?'Tab '+suggestions.join('  '):
    normal?'Enter 发送 · Ctrl-J 换行 · / 命令 · Ctrl-C 清空/退出':
    kind==='approval'?'仅接受键入确认 · Esc 拒绝':kind==='select'?'输入选项 · Esc 返回':'Esc / Ctrl-C 中断',contentWidth);
  const heading=clip(normal?(line(prompt)||'输入目标或 /命令'):active,contentWidth);
  const footer=[heading,...draftLines,hint];
  return {lines:footer,row:2+(index-first),column:Math.min(w,col),suggestions};
}

export function createDarwinTui({input=process.stdin,output=process.stdout,commands=[]}={}){
  let header={},lastHeader='',draft=[],caret=0,closed=false,pending=null;
  let buffered='',pasting=false,pasted='',discardPaste=false,frame,previousRow=0,escapeTimer;
  const wasRaw=Boolean(input.isRaw), wasFlowing=input.readableFlowing===true, decoder=new StringDecoder('utf8');
  const interrupts=new Set(),eofs=new Set();
  const validCommands=commands.filter(cmd=>typeof cmd==='string'&&/^\/[\w.-]{1,40}$/.test(cmd));
  function clearFooter(){
    if(!previousRow)return '';
    const seq='\r'+(previousRow>1?CSI+(previousRow-1)+'A':'')+CSI+'0J';
    previousRow=0;
    return seq;
  }
  function paint(prefix=''){
    if(closed)return;
    frame=renderDarwinFrame({columns:output.columns,rows:output.rows,
      kind:pending?.kind??(lastHeader?'busy':'compose'),prompt:pending?.prompt,draft,caret,commands:validCommands});
    const plane=frame.lines.map(text=>text+CSI+'K').join('\r\n');
    const tail=frame.lines.length-frame.row;
    const cursor='\r'+(tail>0?CSI+tail+'A':'')+(frame.column>1?CSI+(frame.column-1)+'C':'');
    output.write(CSI+'?25l'+clearFooter()+prefix+plane+cursor+CSI+'?25h');
    previousRow=frame.row;
  }
  function append(text,{tone='notice'}={}){
    const body=scrub(text);
    const display=body.length>12000?body.slice(0,12000)+'\n[显示已截断]':body;
    const icon=tone==='user'?'你  ':tone==='assistant'?'Darwin  ':tone==='tool'?'步骤  ':'';
    const width=Math.min(280,Math.max(8,output.columns||80))-1;
    const transcript=wrap(icon+display,width).join('\r\n')+'\r\n';
    paint(transcript);
  }
  function settle(value){
    if(!pending)return;
    const {resolve,signal,abort}=pending;
    signal?.removeEventListener('abort',abort);
    pending=null;draft=[];caret=0;paint();
    resolve(value);
  }
  function insert(text){
    const usable=clusters(scrub(text).slice(0,10000));
    const capacity=Math.max(0,10000-draft.length);
    draft.splice(caret,0,...usable.slice(0,capacity));
    caret+=Math.min(usable.length,capacity);
  }
  function key(token){
    if(token==='\x03'){
      if(pending?.kind==='compose'&&draft.length){draft=[];caret=0;return;}
      for(const call of interrupts)call();
      settle(null);
      return;
    }
    if(token==='\x1b'){
      if(pending?.kind==='approval'||pending?.kind==='select')settle(null);
      else if(pending?.kind==='compose'){draft=[];caret=0;}
      else for(const call of interrupts)call();
      return;
    }
    if(token==='\x04'&&!draft.length){
      for(const call of eofs)call();
      settle(null);
      return;
    }
    if(!pending)return;
    if(token==='\r'){
      const text=draft.join('');
      if(pending.kind==='compose'&&text.trim())append(text,{tone:'user'});
      settle(text);
    }else if(token==='\n'){
      if(pending.kind==='compose')insert('\n');
    }else if(token==='\t'){
      if(pending.kind==='compose'&&frame?.suggestions.length){
        const choice=frame.suggestions[0];
        draft=clusters(choice+' ');caret=draft.length;
      }
    }else if(token==='\x7f'||token==='\b'){
      if(caret)draft.splice(--caret,1);
    }else if(token===CSI+'3~'||token==='\x04'){
      draft.splice(caret,1);
    }else if(token===CSI+'D')caret=Math.max(0,caret-1);
    else if(token===CSI+'C')caret=Math.min(draft.length,caret+1);
    else if([CSI+'H',CSI+'1~','\x1bOH','\x01'].includes(token))caret=0;
    else if([CSI+'F',CSI+'4~','\x1bOF','\x05'].includes(token))caret=draft.length;
    else if(!token.startsWith('\x1b')&&!/[\u0000-\u001f\u007f-\u009f]/u.test(token))insert(token);
  }
  function onData(chunk){
    if(closed)return;
    clearTimeout(escapeTimer);
    buffered+=typeof chunk==='string'?chunk:decoder.write(chunk);
    while(buffered.length){
      if(pasting){
        const end=buffered.indexOf(pasteEnd);
        if(end<0){
          // retain suffix to recognize split end marker, even past input cap
          const count=Math.max(0,buffered.length-(pasteEnd.length-1));
          if(!discardPaste)pasted=(pasted+buffered.slice(0,count)).slice(0,10000);
          buffered=buffered.slice(count);break;
        }
        if(!discardPaste&&pending?.kind==='compose')insert((pasted+buffered.slice(0,end)).slice(0,10000));
        buffered=discardPaste?'':buffered.slice(end+pasteEnd.length);pasting=false;pasted='';continue;
      }
      if(buffered.startsWith(pasteStart)){
        buffered=buffered.slice(pasteStart.length);pasting=true;discardPaste=pending?.kind!=='compose';continue;
      }
      if(buffered[0]==='\x1b'){
        if(buffered==='\x1b'){
          escapeTimer=setTimeout(()=>{buffered='';key('\x1b');paint();},30);
          escapeTimer.unref?.();
          break;
        }
        if(pasteStart.startsWith(buffered))break;
        const seq=/^\x1b(?:\[[0-?]*[ -/]*[@-~]|O[@-~])/.exec(buffered)?.[0];
        if(seq){buffered=buffered.slice(seq.length);key(seq);continue;}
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
    closed=true;clearTimeout(escapeTimer);settle(null);
    input.off('data',onData);input.off('end',onEnd);output.off('resize',onResize);
    try{input.setRawMode(wasRaw);}finally{
      if(!wasFlowing)input.pause();
      output.write(clearFooter()+STOP);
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
      header={...header,...next};
      const current=['Darwin',header.project,header.cwd,header.model,header.mode].filter(Boolean).map(line).join('  ·  ');
      if(current!==lastHeader){lastHeader=current;append(current);}
      else paint();
    },
    append,
    question(prompt,{signal,kind='compose',draft:initialDraft}={}){
      if(closed||signal?.aborted)return Promise.resolve(null);
      if(pending)throw new Error('Darwin TUI 已有一项待输入操作。');
      if(!['compose','approval','select'].includes(kind))throw new Error('Darwin TUI 输入模式无效。');
      return new Promise(resolve=>{
        const abort=()=>settle(null);
        pending={prompt,kind,signal,resolve,abort};
        // A restored draft is display/edit state only. Never pre-fill approval or selection.
        if(kind==='compose'&&typeof initialDraft==='string')insert(initialDraft.slice(0,10000));
        signal?.addEventListener('abort',abort,{once:true});
        if(kind!=='compose'&&prompt)append(prompt);
        else paint();
      });
    },
    onInterrupt(callback){interrupts.add(callback);return ()=>interrupts.delete(callback);},
    onEof(callback){eofs.add(callback);return ()=>eofs.delete(callback);},
    close,
  };
}
