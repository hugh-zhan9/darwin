// Darwin's terminal presentation only. No filesystem, model, or permission actions.
import { StringDecoder } from 'node:string_decoder';

const CSI='\x1b[';
const muted=CSI+'2;90m', resetStyle=CSI+'0m';
const START=CSI+'?1049h'+CSI+'?7l'+CSI+'?2004h';
const STOP=CSI+'?2004l'+CSI+'?7h'+CSI+'?1049l'+CSI+'?25h';
const pasteStart=CSI+'200~',pasteEnd=CSI+'201~';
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

// Returns the text plane and cursor only, with no terminal control sequences.
// Treat everything belonging to the user/model/project as text, including ESC.
const toneLabel={user:'› ',assistant:'● ',tool:'  ',notice:'',approval:'Approval  '};
const wrappedCache=new WeakMap();
function rowsFor(entry,width){
  let cached=wrappedCache.get(entry);
  if(cached?.width===width&&cached.text===entry.text&&cached.tone===entry.tone)return cached.rows;
  const prefix=Object.hasOwn(toneLabel,entry.tone)?toneLabel[entry.tone]:'';
  const columns=cells(prefix);
  const rows=wrap(scrub(entry.text),Math.max(1,width-columns))
    .map((text,i)=>(i?' '.repeat(columns):prefix)+text);
  wrappedCache.set(entry,{width,text:entry.text,tone:entry.tone,rows});
  return rows;
}
function clipPath(value,max){
  const text=line(value);
  if(cells(text)<=max)return text;
  if(max<3)return clip(text,max);
  // Show both the path root and deepest directories as space permits.
  const tail=[];let used=0;
  for(const unit of clusters(text).reverse()){
    const size=width(unit);
    if(used+size>max-2)break;
    tail.unshift(unit);used+=size;
  }
  return clip(text,1)+'…'+tail.join('');
}

const sessionUuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
function footerIdentity(header,contentWidth){
  const sep='  ·  ', sepWidth=cells(sep), model=line(header.model), cwd=line(header.cwd);
  const id=typeof header.sessionId==='string'&&sessionUuid.test(header.sessionId)&&header.sessionId.length<=contentWidth?
    header.sessionId:'';
  // The UUID is never elided. If there is no room beside it, compact the
  // other fields (directory first among them), or omit them entirely.
  const budget=contentWidth-(id?id.length+sepWidth:0);
  if(budget<1)return id;
  const textFields=[model,cwd].filter(Boolean);
  if(cells(textFields.join(sep))<=budget)return [...textFields,id].filter(Boolean).join(sep);
  let modelName=clip(model,cwd?Math.floor(budget/2):budget);
  let pathWidth=budget-cells(modelName)-(modelName&&cwd?sepWidth:0);
  if(cwd&&pathWidth<6){modelName='';pathWidth=budget;}
  const path=clipPath(cwd,Math.max(0,pathWidth));
  return [modelName,path,id].filter(Boolean).join(sep);
}

export function renderDarwinFrame({columns=80,rows=24,header={},entries=[],offset=0,showDetails=false,
  prompt='',kind='compose',draft=[],caret=draft.length,commands=[]}={}){
  const w=Math.min(360,Math.max(2,columns||80)),h=Math.max(1,rows||24);
  const contentWidth=w-1;
  const active=kind==='approval'?'Confirmation required':kind==='select'?'Select locally':kind==='busy'?'Working':'Input';
  const normal=kind==='compose', dq=normal?'› ':kind==='busy'?'  ':'? ';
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
  const maxDraft=normal?Math.min(4,Math.max(1,h-8)):1;
  const first=Math.max(0,index-maxDraft+1);
  const showPlaceholder=normal&&h>=5&&draftUnits.length===0;
  const draftLines=all.slice(first,first+maxDraft).map((value,i)=>
    (first+i===0?dq:' '.repeat(cells(dq)))+(showPlaceholder&&i===0?'Type a task…':value));
  const suggestions=normal&&draftUnits[0]==='/'&&!after&&/^[\w/.-]+$/.test(before)?
    commands.filter(command=>command.startsWith(before)).slice(0,5):[];
  const state=line(header.state)||active;
  const mode=line(header.permissions??header.mode);
  const access=line(header.mode);
  const draftTone=showPlaceholder?'muted':'plain';
  const elevated=/^bypass permissions on$|controlled edits|git worktree|confirm each (?:write|edit)|accept edits|^plan|subagents|peers|handoff|preferences|objection/i.test(mode);
  const accessLabel=(elevated||kind==='approval')?mode:['Chat only','Read only','Controlled edits','Manual','Accept edits','Plan'].includes(access)?access:'';
  const shortcut=header.canCyclePermission===true&&normal?'Shift+Tab to cycle':'';
  const status=clip([accessLabel,shortcut].filter(Boolean).join('  ·  '),contentWidth);
  const statusTone=access==='Bypass permissions'?'danger':'muted';
  const {attempt,maxRetries}=header.modelRetry??{};
  const retry=Number.isSafeInteger(attempt)&&Number.isSafeInteger(maxRetries)&&attempt>=1&&attempt<=maxRetries&&maxRetries<=10;
  const pendingLabel=header.modelPending===true?(retry?'… Retrying '+attempt+'/'+maxRetries:'Pondering…'):'';
  const runtime=pendingLabel||(kind==='busy'&&/…$/.test(state)?state:'');
  const meta=footerIdentity(header,contentWidth);
  // Shrinking a live terminal never clears the draft or exits raw mode. The
  // start-up gate chooses readline for already-small terminals.
  if(h<5) {
    const details=status||meta;
    const rows=[['Darwin','plain'],...draftLines.map(text=>[text,draftTone]),...(details?[[details,status?statusTone:'muted']]:[])].slice(-h);
    const row=Math.max(1,rows.length-(details?1:0));
    return {lines:rows.map(([text])=>clip(text,contentWidth)),styles:rows.map(([,style])=>style),
      row,column:Math.min(w,col),maxOffset:0,suggestions};
  }
  const top=[clip(['Darwin',line(header.version)].filter(Boolean).join('  ·  '),contentWidth)];
  const approvalHint='Type to confirm · Esc decline · PgUp details';
  const contextual=h>=8&&(suggestions.length?'Tab '+suggestions.join('  '):
    kind==='approval'?approvalHint:kind==='select'?'Esc back':(kind==='busy'||runtime)?[runtime,'Esc to interrupt'].filter(Boolean).join('  ·  '):/^(Handoff|Tea)/.test(prompt)?line(prompt):'');
  const rule='─'.repeat(contentWidth);
  const frameBox=h>=8;
  const footer=[
    ...(contextual?[[clip(contextual,contentWidth),'muted']]:[]),
    ...(frameBox?[[rule,'muted']]:[]),
    ...draftLines.map((text,i)=>[text,i===0?draftTone:'plain']),
    ...(frameBox?[[rule,'muted']]:[]),
    ...(h>=6&&meta?[[meta,'muted']]:[]),
    ...(status?[[status,statusTone]]:[]),
  ];
  const bodyHeight=Math.max(0,h-top.length-footer.length);
  const history=entries.flatMap(entry=>{
    const style=entry.tone==='user'?'user':entry.tone==='tool'?'muted':'plain';
    const rows=rowsFor(entry,contentWidth).map(text=>[text,style]);
    if(showDetails&&entry.details?.length)
      for(const detail of entry.details)rows.push(...wrap(scrub(detail),Math.max(1,contentWidth-6)).map(text=>['      '+text,'plain']));
    return rows;
  });
  const maxOffset=Math.max(0,history.length-bodyHeight);
  const boundedOffset=Math.min(maxOffset,Math.max(0,offset));
  const end=history.length-boundedOffset;
  const recent=history.slice(Math.max(0,end-bodyHeight),end);
  if(boundedOffset&&bodyHeight>1)recent[bodyHeight-1]=[clip('History · PgDn to latest',contentWidth),'muted'];
  const inputRow=top.length+bodyHeight+(contextual?1:0)+(frameBox?1:0)+1;
  // Keep the transcript under the header and pad the middle, never the prompt.
  const body=Array.from({length:bodyHeight},(_,i)=>recent[i]??['','plain']);
  const paintedRows=[...top.map(text=>[text,'plain']),...body,...footer];
  return {lines:paintedRows.map(([text])=>clip(text,contentWidth)),styles:paintedRows.map(([,style])=>style),
    row:Math.min(h,inputRow+(index-first)),column:Math.min(w,col),maxOffset,suggestions};
}

export function createDarwinTui({input=process.stdin,output=process.stdout,commands=[],env=process.env}={}){
  const color=!env.NO_COLOR;
  const background=Number(String(env.COLORFGBG??'').split(';').at(-1));
  const light=background===7||background===15||background>=244&&background<=255;
  const userShade=CSI+(light?'48;5;254;38;5;235m':'48;5;238;38;5;255m');
  let header={},entries=[],entryLength=0,draft=[],caret=0,offset=0,closed=false,pending=null;
  let buffered='',pasting=false,pasted='',discardPaste=false,frame,escapeTimer,geometry='';
  const wasRaw=Boolean(input.isRaw), wasFlowing=input.readableFlowing===true, decoder=new StringDecoder('utf8');
  const interrupts=new Set(),eofs=new Set(),cycles=new Set();
  let suggestionsHidden=false,showDetails=false;
  const validCommands=commands.filter(cmd=>typeof cmd==='string'&&/^\/[\w.-]{1,40}$/.test(cmd));
  function paint(){
    if(closed)return;
    const previous=frame, currentGeometry=output.columns+'x'+output.rows;
    const resized=geometry!==currentGeometry;
    geometry=currentGeometry;
    frame=renderDarwinFrame({columns:output.columns,rows:output.rows,header,entries,offset,showDetails,
      kind:pending?.kind??(entries.length?'busy':'compose'),prompt:pending?.prompt,draft,caret,commands:suggestionsHidden?[]:validCommands});
    offset=Math.min(offset,frame.maxOffset);
    const ansi=(row,col)=>CSI+row+';'+col+'H';
    const plane=frame.lines.map((text,i)=>{
      const style=frame.styles[i];
      if(!resized&&previous?.lines[i]===text&&previous?.styles[i]===style)return '';
      const presented=!color||!text?text:style==='danger'?CSI+'31m'+text+resetStyle:style==='muted'?muted+text+resetStyle:style==='user'?
        userShade+text+' '.repeat(Math.max(0,Math.min(360,output.columns||80)-1-cells(text)))+resetStyle:text;
      return ansi(i+1,1)+presented+CSI+'K';
    }).join('');
    output.write(CSI+'?25l'+(resized?CSI+'2J':'')+plane+ansi(frame.row,frame.column)+CSI+'?25h');
  }
  function append(text,{tone='notice',details=[]}={}){
    const body=scrub(text);
    const display=body.length>65536?body.slice(0,65536)+'\n[Display truncated]':body;
    const entry={text:display,tone,details:Array.isArray(details)?details.slice(0,12).map(text=>scrub(text).slice(0,1500)):[]};
    entry.weight=display.length+entry.details.reduce((total,detail)=>total+detail.length,0);
    entries.push(entry);
    entryLength+=entry.weight;
    if(offset>0)offset+=rowsFor(entry,Math.min(360,Math.max(2,output.columns||80))-1).length;
    while(entries.length>200||entryLength>240_000)entryLength-=entries.shift().weight;
    paint();
  }
  function settle(value){
    if(!pending)return;
    const {resolve,signal,abort}=pending;
    signal?.removeEventListener('abort',abort);
    pending=null;draft=[];caret=0;offset=0;suggestionsHidden=false;paint();
    resolve(value);
  }
  function insert(text){
    suggestionsHidden=false;
    const usable=clusters(scrub(text).slice(0,10000));
    const capacity=Math.max(0,10000-draft.length);
    const added=usable.slice(0,capacity).join('');
    const prefix=draft.slice(0,caret).join('')+added;
    const suffix=draft.slice(caret).join('');
    caret=clusters(prefix).length;
    draft=clusters(prefix+suffix);
  }
  function toggleDetails(){
    if(pending?.kind==='approval'||pending?.kind==='select')return;
    showDetails=!showDetails;offset=0;paint();
  }
  function key(token){
    if(token==='\x0f'){toggleDetails();return;}
    if(token==='\x03'){
      if(pending?.kind==='compose'&&draft.length){draft=[];caret=0;return;}
      for(const call of interrupts)call('ctrl-c');
      settle(null);
      return;
    }
    if(token==='\x1b'){
      if(pending?.kind==='approval'||pending?.kind==='select')settle(null);
      else if(pending?.kind==='compose'){suggestionsHidden=true;}
      else for(const call of interrupts)call('escape');
      return;
    }
    if(token==='\x04'&&!draft.length){
      for(const call of eofs)call();
      settle(null);
      return;
    }
    if(token===CSI+'5~'){offset=Math.min(frame.maxOffset,offset+Math.max(1,(output.rows||24)-9));return;}
    if(token===CSI+'6~'){offset=Math.max(0,offset-Math.max(1,(output.rows||24)-9));return;}
    if(!pending)return;
    if(token===CSI+'Z'){
      if(pending.kind==='compose'&&!frame.suggestions.length&&header.canCyclePermission===true)
        for(const call of cycles)call();
      return;
    }
    if(token==='\r'){
      const text=draft.join('');
      if(pending.kind==='compose'&&pending.echo&&text.trim())append(text,{tone:'user'});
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
        // Keystrokes in the paste packet are untrusted; do not allow a
        // pasted delimiter plus Enter or Shift+Tab to escape into the UI.
        buffered='';pasting=false;pasted='';continue;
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
      output.write(STOP);
    }
  }
  try {
    input.setRawMode(true);
    output.write(START);
    input.on('data',onData);input.once('end',onEnd);output.on('resize',onResize);
    input.resume();paint();
  } catch(error){try{close();}catch{/* preserve initialization error */}throw error;}
  return {
    setHeader(next){header={...header,...next};paint();},
    append,toggleDetails,
    clearToolDetails(){
      showDetails=false;
      for(const entry of entries)if(entry.details.length){
        entryLength-=entry.weight;
        entry.text=entry.text.replace(/ · Ctrl\+O for details$/,'');
        entry.weight=entry.text.length;entry.details=[];
        entryLength+=entry.weight;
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
        if(kind==='compose'&&typeof initialDraft==='string')insert(initialDraft.slice(0,10000));
        signal?.addEventListener('abort',abort,{once:true});
        offset=0;
        if(kind!=='compose'&&prompt)append(prompt,{tone:kind});
        else paint();
      });
    },
    onInterrupt(callback){interrupts.add(callback);return ()=>interrupts.delete(callback);},
    onCyclePermission(callback){cycles.add(callback);return ()=>cycles.delete(callback);},
    onEof(callback){eofs.add(callback);return ()=>eofs.delete(callback);},
    close,
  };
}
