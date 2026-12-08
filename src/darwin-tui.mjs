// Darwin's terminal presentation only. No filesystem, model, or permission actions.
import { homedir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';

const CSI='\x1b[';
const resetStyle=CSI+'0m';
const lightStyle={accent:'1;38;5;62m',heading:'1;38;5;25m',added:'38;5;28m',danger:'38;5;160m',
  warn:'38;5;130m',activity:'38;5;31m',muted:'38;5;243m',rule:'38;5;250m',code:'38;5;24m',user:'48;5;254;38;5;234m'};
const darkStyle={accent:'1;38;5;111m',heading:'1;38;5;117m',added:'38;5;78m',danger:'38;5;203m',
  warn:'38;5;214m',activity:'38;5;81m',muted:'38;5;245m',rule:'38;5;239m',code:'38;5;152m',user:'48;5;237;38;5;255m'};
const START=CSI+'?1049h'+CSI+'?7l'+CSI+'?2004h'+CSI+'?1007s'+CSI+'?1007l';
const STOP=CSI+'?1007r'+CSI+'?2004l'+CSI+'?7h'+CSI+'?1049l'+CSI+'?25h';
const pasteStart=CSI+'200~',pasteEnd=CSI+'201~';
const spinner='⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏', spinnerMs=80;
const spinnerAt=ms=>spinner[Math.floor(ms/spinnerMs)%spinner.length];
const displayLimit=65_536, truncation='\n[Display truncated]';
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
function rowsFor(entry,width,now=Date.now()){
  const toolState=entry.tool;
  const preview=toolState?.status==='running'?'':toolState?.preview;
  let display=entry.text;
  if(toolState){
    const running=toolState.status==='running';
    const ms=Math.max(0,(running?now:toolState.finishedAt)-toolState.startedAt), elapsed=(ms/1000).toFixed(1)+'s';
    display=running?`${spinnerAt(ms)} ${display}  ${elapsed}`:
      `${toolState.status==='error'?'✗':'✓'} ${display}  (${elapsed})`;
  }
  let cached=wrappedCache.get(entry);
  if(cached?.width===width&&cached.text===display&&cached.tone===entry.tone&&cached.preview===preview)return cached.rows;
  const prefix=Object.hasOwn(toneLabel,entry.tone)?toneLabel[entry.tone]:'  ';
  const columns=cells(prefix);
  const rows=[];
  const markdown=entry.tone==='assistant'||entry.tone==='notice', tool=entry.tone==='tool';
  let fence='',diffFence=false;
  for(let text of scrub(display).split('\n')){
    const marker=markdown?/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text):null;
    if(marker&&(!fence||marker[1].startsWith(fence)&&!marker[2].trim())){
      fence=fence?'':marker[1];diffFence=Boolean(fence)&&marker[2].trim().toLowerCase()==='diff';
      continue;
    }
    let style=entry.tone==='user'?'user':fence?'code':tool?'muted':'plain';
    if(entry.tone==='diff'||diffFence){
      const diff=diffTone(text);
      if(diff!=='plain')style=diff;
    }else if(tool){
      const sign=text.trimStart()[0];
      if(toolState?.status==='running'||sign==='▶')style='activity';
      else if(sign==='✓'||sign==='+')style='added';
      else if(sign==='✗'||sign==='-')style='danger';
    }else if(markdown&&!fence){
      if(/^#{1,3} /.test(text))style='heading';
      else{
        style='markdown';
        if(text.startsWith('- '))text='• '+text.slice(2);
      }
    }
    const gutter=fence?'│ ':'';
    for(const part of wrap(text,Math.max(1,width-columns-gutter.length)))
      rows.push([(rows.length?' '.repeat(columns):prefix)+gutter+part,style]);
  }
  if(preview)rows.push(['    └ '+clip(preview,Math.max(1,width-6)),toolState.status==='error'?'danger':'muted']);
  wrappedCache.set(entry,{width,text:display,tone:entry.tone,preview,rows});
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
const modeTones={Plan:'activity','Auto-edit':'added','Full-auto':'danger','Bypass permissions':'danger'};
const commandDescriptions={'/help':'全部命令','/plan':'开关 Plan 只读规划模式','/model':'查看或切换模型',
  '/clarify':'分轮澄清需求','/split':'拆分任务','/spec':'制定技术方案','/exec':'按计划执行',
  '/compact':'压缩会话上下文','/diff':'查看工作区差异','/tea':'双视角只读茶话','/alt':'管理备选方案',
  '/deliver':'发起研发交付','/fix':'按编号快修 Issue','/skills':'查看可用技能','/mcp':'查看 MCP 工具',
  '/resume':'查看或恢复会话','/clear':'开启新会话','/exit':'退出 Darwin','/quit':'退出 Darwin'};

function fuzzy(query,text){
  const haystack=text.toLowerCase();
  let index=-1;
  for(const char of query.toLowerCase())if((index=haystack.indexOf(char,index+1))<0)return false;
  return true;
}

function completions(before,after,commands,files){
  if(!after&&/^\/[\w.-]*$/.test(before)){
    const matches=commands.flatMap(command=>{
      const [name,description,takesArg]=typeof command==='string'?[command]:Array.isArray(command)?command:
        [command?.name,command?.description,command?.takesArg];
      return typeof name==='string'&&/^\/[\w.-]{1,40}$/.test(name)&&name.startsWith(before)?
        [{name,description:line(description??commandDescriptions[name]),takesArg:takesArg===true}]:[];
    }).sort((a,b)=>Number(b.name===before)-Number(a.name===before)).slice(0,6);
    return matches.length?{matches,replace:0}:null;
  }
  const mention=files&&(!after||/^\s/.test(after))&&/(?:^|\s)@(\S*)$/.exec(before);
  if(!mention)return null;
  const matches=[];
  for(const path of files())if(fuzzy(mention[1],path)){
    matches.push({name:path});
    if(matches.length===6)break;
  }
  return matches.length?{matches,replace:clusters('@'+mention[1]).length}:null;
}

const visibleAgents=(header,agentNav=-1)=>{
  const list=Array.isArray(header.agents)&&header.agents.length>1?header.agents:[];
  if(!list.length)return [];
  const activeId=header.activeAgentId||'main';
  const active=list.some(agent=>agent.id!=='main'&&(agent.status==='running'||agent.status==='queued'));
  return active||activeId!=='main'||agentNav>=0?list:[];
};

// Returns the text plane, style metadata, and cursor without control sequences.
export function renderDarwinFrame({columns=80,rows=24,header={},entries=[],offset=0,showDetails=false,
  kind='compose',draft=[],caret=draft.length,commands=[],menu,suggestionIndex=0,picker,agentNav=-1,now=Date.now(),activitySince=now,activity}={}){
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
  const showPlaceholder=normal&&h>=5&&draftUnits.length===0;
  const draftTone=showPlaceholder?'muted':'plain';
  const draftLines=all.slice(first,first+maxDraft).map((value,i)=>{
    const text=(first+i===0?dq:' '.repeat(cells(dq)))+(showPlaceholder&&i===0?'输入任务或 / 查看命令…':value);
    const style=!showPlaceholder&&first+i===0&&slashToken.test(text)?'slashDraft':i===0?draftTone:'plain';
    return [text,style];
  });
  const matches=composing&&h>=5?(menu===undefined?completions(before,after,commands):menu)?.matches??[]:[];
  const suggestions=matches.map(({name})=>name);
  const agents=picker?[]:visibleAgents(header,agentNav);
  const activeAgentId=header.activeAgentId||'main';
  const subagent=agents.length>0&&activeAgentId!=='main';
  const activeAgent=agents.find(agent=>agent.id===activeAgentId);
  const state=line(header.state), access=line(header.mode), model=line(header.model), cwd=compactHome(header.cwd);
  const agentMode=Object.hasOwn(modeTones,access);
  const accessLabel=kind==='approval'||!agentMode?line(header.permissions)||access:access;
  const modeLabel=accessLabel?'● '+accessLabel:'';
  const context=line(header.context), fixed=[modeLabel,context].filter(Boolean);
  const modelWidth=contentWidth-cells(fixed.join(sep))-(fixed.length?sep.length:0);
  let left=clip([modeLabel,clipPath(model,Math.max(0,modelWidth)),context].filter(Boolean).join(sep),contentWidth);
  const streaming=header.streaming===true, thinking=header.thinking===true||header.modelPending===true;
  const elapsed=Math.max(0,now-activitySince);
  let right=streaming||thinking?`${spinnerAt(elapsed)} ${(elapsed/1000).toFixed(1)}s`:
    composing?[...(normal&&header.canCyclePermission===true?['Shift+Tab 模式']:[]),'Ctrl+O 详情'].join(sep):'';
  if(agents.length&&agentNav<0&&composing&&!streaming&&!thinking){
    const withNavigation=[right,subagent?'Esc 选择代理':'Ctrl+G 子代理'].filter(Boolean).join(sep);
    if(cells(left)+cells(withNavigation)+(left?2:0)<=contentWidth)right=withNavigation;
  }
  const rightWidth=right&&cells(left)+cells(right)+(left?2:0)<=contentWidth?cells(right):0;
  const pathWidth=contentWidth-cells(left)-(left?sep.length:0)-(rightWidth?rightWidth+2:0);
  if(cwd&&pathWidth>=Math.min(4,cells(cwd)))left=[left,clipPath(cwd,pathWidth)].filter(Boolean).join(sep);
  const status=rightWidth?left+' '.repeat(contentWidth-cells(left)-rightWidth)+right:left;
  const statusRow=[status,agentMode?modeTones[access]:'muted',modeLabel.length];
  const {attempt,maxRetries}=header.modelRetry??{};
  const retry=Number.isSafeInteger(attempt)&&Number.isSafeInteger(maxRetries)&&attempt>=1&&attempt<=maxRetries&&maxRetries<=10;
  const runtime=streaming?'Streaming':thinking?(retry?'… Retrying '+attempt+'/'+maxRetries:'Pondering…'):
    kind==='busy'&&/^(?:Running|Working)\b/i.test(state)?state:'';
  // Shrinking a live terminal never clears the draft or exits raw mode. The
  // start-up gate chooses readline for already-small terminals.
  if(h<5&&!picker) {
    const details=h>1&&status;
    const rows=[[brand,'accent'],...draftLines,...(details?[statusRow]:[])].slice(-h);
    const row=rows.length-(details?1:0);
    return {lines:rows.map(([text])=>clip(text,contentWidth)),styles:rows.map(([,style])=>style),styleEnds:rows.map(([,,end])=>end),
      row,column:Math.min(w,col),maxOffset:0,suggestions};
  }
  const frameBox=h>=6, rule=['─'.repeat(contentWidth),'rule'];
  const location=subagent?(activeAgent?.kind==='command'?'命令：':'子代理：')+line(activeAgent?.label??activeAgentId)+
    (agentNav<0?' · Esc 返回选择':''):cwd;
  let top=h<5?[]:[[[brand,location].filter(Boolean).join(' · '),'accent',brand.length]];
  const approvalHint='Type to confirm · Esc decline · PgUp details';
  const contextual=frameBox&&(agentNav>=0?'↑/↓ 选择代理 · Enter 切换 · Esc 取消':kind==='approval'?approvalHint:kind==='select'?'Esc back':runtime?[runtime,
    kind==='busy'&&draftUnits.length?'Ctrl+C to clear':'Esc to interrupt'].join(sep):'');
  const footer=[
    ...(frameBox&&!picker?[rule]:[]),
    ...(!picker?draftLines:[]),
    ...(frameBox&&!picker?[rule]:[]),
    ...(h>=5?[statusRow]:[]),
  ];
  const queued=Array.isArray(header.queued)?header.queued.map(line).filter(Boolean):[];
  const showQueued=!picker&&!suggestions.length&&frameBox&&queued.length>0;
  const hintRows=suggestions.length?2:Number(Boolean(contextual))+Number(showQueued);
  const selected=agentNav>=0?agentNav:Math.max(0,agents.findIndex(agent=>agent.id===activeAgentId));
  const available=h-top.length-footer.length-hintRows-1;
  let limit=Math.max(0,Math.min(5,available)), start=Math.max(0,selected-limit+1);
  if(activity&&!picker&&frameBox&&h>=10&&!agents.slice(start,start+limit).some(agent=>agent.id===activity.viewId)){
    const {status,ts,startedAt,finishedAt}=activity;
    const running=status==='running', failed=status==='error';
    const duration=startedAt==null?'':(Math.max(0,(running?now:finishedAt??startedAt)-startedAt)/1000).toFixed(1)+'s';
    const state=[running?'running':failed?'failed':'',duration].filter(Boolean).join(' ');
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
      const icon=running?spinnerAt(agent.startedAt===undefined?now:duration):current?'●':agent.status==='done'?'✓':agent.status==='error'?'✗':'○';
      const iconTone=running?'activity':current?'accent':agent.status==='done'?'added':agent.status==='error'?'danger':'muted';
      const label=(focused?'❯ ':'  ')+icon+' '+line(agent.label);
      const meta=line(agent.meta)||(agent.startedAt!==undefined&&(running||agent.finishedAt!==undefined)?(duration/1000).toFixed(1)+'s':'');
      footer.push([label+(meta?'  '+meta:''),current||focused?'accent':'muted',label.length,iconTone]);
    }
  }
  if(!entries.length&&!picker&&!subagent&&h>=12&&contentWidth>=logoGutter+'Darwin CLI 0.1.0'.length&&
    h>=logo.length+1+footer.length+hintRows){
    const welcome=[`Darwin CLI ${line(header.version)||'0.1.0'}`,
      [model||'未选择模型',line(header.metaSummary)].filter(Boolean).join(' · '),cwd,
      (access?'● '+access+' · ':'')+'Shift+Tab 切换权限','/tea 茶话 · /deliver 交付 · /fix 快修 · /help 命令'];
    const infoWidth=contentWidth-logoGutter;
    top=[['','plain'],...logo.map(({plain},i)=>['  '+plain+'   '+
      (cells(welcome[i])<=infoWidth?welcome[i]:clip(welcome[i],infoWidth-1).trimEnd()+'…'),'logo'])];
  }
  let hints=contextual?[[contextual,'muted']]:[];
  let pickerRow=0,pickerColumn=1;
  if(picker){
    const room=h-top.length-footer.length-(h>=8?1:0);
    const divider=frameBox&&room>=5, title=room>=2, filter=picker.searchable&&room>=3, help=room>=4;
    const base=Number(divider)+Number(title)+Number(filter)+Number(help);
    const preview=picker.preview.slice(0,Math.min(6,Math.max(0,room-base-1)));
    const desiredChoices=Math.min(8,Math.max(1,picker.choices.length));
    let slack=Math.max(0,room-base-preview.length-desiredChoices);
    const bottomDivider=frameBox&&slack>=1;
    slack-=Number(bottomDivider);
    const gapTop=slack>=1&&(title||filter||preview.length>0);
    slack-=Number(gapTop);
    const gapBottom=help&&slack>=1;
    const limit=Math.min(8,Math.max(1,room-base-preview.length-Number(bottomDivider)-Number(gapTop)-Number(gapBottom)));
    const start=Math.max(0,picker.selected-limit+1);
    const visible=picker.choices.slice(start,start+limit);
    const rawLabels=visible.map(({label})=>line(label));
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
    const keys=picker.searchable?'':picker.items.map(item=>item.key).filter(key=>key&&clusters(key).length===1).join('/');
    const range=picker.choices.length>visible.length?`${start+1}–${start+visible.length}/${picker.choices.length} · `:'';
    const filterText='筛选: '+picker.query;
    hints=[...(divider?[rule]:[]),...(title?[[line(picker.title),'accent']]:[]),
      ...preview.map(text=>['  '+text,diffTone(text)]),...(filter?[[filterText,'plain']]:[]),
      ...(gapTop?[['','plain']]:[]),
      ...(choices.length?choices:[['  无匹配选项','muted']]),
      ...(gapBottom?[['','plain']]:[]),
      ...(help?[['  '+range+(keys?keys+' 直选 · ':'')+'↑↓ 选择 · Enter 确认 · Esc 取消','muted']]:[]),
      ...(bottomDivider?[rule]:[])];
    pickerRow=Number(divider)+Number(title)+preview.length+(filter?0:Number(gapTop)+picker.selected-start);
    if(filter)pickerColumn=cells(clip(filterText,contentWidth))+1;
  }else if(suggestions.length){
    const selected=Math.min(suggestionIndex,matches.length-1);
    if(h>=12){
      const count=Math.min(6,h-top.length-footer.length-(entries.length?2:1)), start=Math.max(0,selected-count+1);
      const visible=matches.slice(start,start+count);
      const nameWidth=Math.max(...visible.map(({name})=>cells(line(name))));
      hints=[...visible.map(({name,description},i)=>{
        const active=start+i===selected, label=(active?'❯ ':'  ')+line(name);
        return [label+(description?' '.repeat(nameWidth-cells(line(name))+2)+description:''),active?'accent':'muted',label.length];
      }),['  ↑↓ 选择 · Tab 补全 · Esc 收起','muted']];
    }else{
      const label='❯ '+line(matches[selected].name);
      hints=[[`${label}  ·  ${selected+1}/${matches.length}  ·  ↑↓ · Tab · Esc`,'accent',label.length]];
    }
  }
  if(showQueued){
    const suffix=queued.length>1?`  (共 ${queued.length} 条排队 · 再按回车立即插队)`:'  (再按回车立即插队)';
    const latest=queued.at(-1);
    const budget=Math.max(4,contentWidth-cells('  ▸ ')-cells(suffix));
    const shown=cells(latest)<=budget?latest:clip(latest,budget-1)+'…';
    hints.push(['  ▸ '+shown+suffix,'muted']);
    if(top.length+hints.length+footer.length>h)top=[];
  }
  const bodyHeight=Math.max(0,h-top.length-hints.length-footer.length);
  const history=[];
  for(const [i,entry] of entries.entries()){
    if(i&&(entry.tone!=='tool'||entries[i-1].tone!=='tool'))history.push(['','plain']);
    for(const row of rowsFor(entry,contentWidth,now))history.push(row);
    if(showDetails&&entry.details?.length)for(const detail of entry.details)
      for(const text of wrap(scrub(detail),Math.max(1,contentWidth-6)))history.push(['      '+text,'plain']);
  }
  const maxOffset=Math.max(0,history.length-bodyHeight);
  const boundedOffset=Math.min(maxOffset,Math.max(0,offset));
  const end=history.length-boundedOffset;
  const recent=history.slice(Math.max(0,end-bodyHeight),end);
  if(boundedOffset&&bodyHeight>1)recent[bodyHeight-1]=[clip('History · PgDn to latest',contentWidth),'muted'];
  const inputRow=top.length+bodyHeight+hints.length+(frameBox?1:0)+1;
  // Keep the transcript under the header and pad the middle, never the prompt.
  const body=Array.from({length:bodyHeight},(_,i)=>recent[i]??['','plain']);
  const paintedRows=[...top,...body,...hints,...footer];
  return {lines:paintedRows.map(([text])=>clip(text,contentWidth)),styles:paintedRows.map(([,style])=>style),
    styleEnds:paintedRows.map(([,,end])=>end),iconTones:paintedRows.map(([,,,tone])=>tone),
    row:picker?top.length+bodyHeight+pickerRow+1:Math.min(h,inputRow+(index-first)),
    column:Math.min(w,picker?pickerColumn:col),maxOffset,suggestions};
}

export function createDarwinTui({input=process.stdin,output=process.stdout,commands=[],files,env=process.env}={}){
  const color=!env.NO_COLOR;
  const background=Number(String(env.COLORFGBG??'').split(';').at(-1));
  const light=background===7||background===15||background>=244&&background<=255;
  const ansiStyle=light?lightStyle:darkStyle;
  const userAccent=ansiStyle.user.split(';',3).join(';')+';'+ansiStyle.accent;
  let header={},draft=[],caret=0,closed=false,pending=null;
  let streamTimer,spinnerTimer,activitySince;
  const views=new Map();
  let activeView='main',agentNav=-1;
  function getView(id){
    if(!views.has(id))views.set(id,{entries:[],entryLength:0,stream:null,streamText:'',streamCR:false,offset:0,history:[],activity:null});
    return views.get(id);
  }
  const main=getView('main');
  let historyIndex=-1,historyDraft;
  let buffered='',pasting=false,pasted='',discardPaste=false,frame,escapeTimer,geometry='';
  const wasRaw=Boolean(input.isRaw), wasFlowing=input.readableFlowing===true, decoder=new StringDecoder('utf8');
  const interrupts=new Set(),eofs=new Set(),cycles=new Set(),steers=new Set(),selectAgents=new Set();
  let suggestionsHidden=false,showDetails=false;
  let menu=null,suggestionIndex=0,menuDraft,menuCaret;
  const inputKind=()=>pending?.kind??(main.entries.length||header.streaming===true||header.modelPending===true||header.thinking===true||
    /^(?:Running|Working)\b/i.test(header.state)?'busy':undefined);
  function refreshMenu(){
    const text=(pending?.kind==='compose'||inputKind()==='busy')&&!suggestionsHidden&&(output.rows||24)>=5?draft.join(''):'';
    if(text===menuDraft&&caret===menuCaret)return;
    menuDraft=text;menuCaret=caret;
    const next=text?completions(draft.slice(0,caret).join(''),draft.slice(caret).join(''),commands,files):null;
    if(next?.matches.length!==menu?.matches.length||Boolean(next?.replace)!==Boolean(menu?.replace)||
      next?.matches.some(({name},i)=>name!==menu.matches[i].name))suggestionIndex=0;
    menu=next;
  }
  function paint(){
    if(closed)return;
    clearTimeout(streamTimer);streamTimer=undefined;
    for(const view of views.values()){
      const {stream,streamText,entries}=view;
      if(!stream||stream.text===streamText)continue;
      const anchored=view.offset>0&&stream===entries.at(-1);
      const width=Math.min(360,Math.max(2,output.columns||80))-1;
      const before=anchored?rowsFor(stream,width).length:0;
      view.entryLength+=streamText.length-stream.weight;
      stream.text=streamText;stream.weight=streamText.length;
      if(anchored)view.offset+=rowsFor(stream,width).length-before;
      trimEntries(view);
    }
    const active=header.thinking===true||header.modelPending===true||header.streaming===true;
    if(active)activitySince??=Date.now();
    else activitySince=undefined;
    const runningAgent=Array.isArray(header.agents)&&header.agents.some(agent=>agent.status==='running');
    if(active||runningAgent||[...views.values()].some(view=>view.activity?.status==='running'||view.entries.some(entry=>entry.tool?.status==='running'))){
      spinnerTimer??=setInterval(paint,spinnerMs).unref();
    }else if(spinnerTimer){clearInterval(spinnerTimer);spinnerTimer=undefined;}
    refreshMenu();
    const previous=frame, currentGeometry=output.columns+'x'+output.rows;
    const resized=geometry!==currentGeometry;
    geometry=currentGeometry;
    const shownViewId=agentNav>=0?header.agents?.[agentNav]?.id??activeView:activeView;
    const view=getView(shownViewId);
    frame=renderDarwinFrame({columns:output.columns,rows:output.rows,
      header:shownViewId===activeView?header:{...header,activeAgentId:shownViewId},entries:view.entries,offset:view.offset,showDetails,
      kind:inputKind(),draft,caret,menu,suggestionIndex,activitySince,agentNav,activity:view.activity,picker:pending?.kind==='pick'?pending:undefined});
    view.offset=Math.min(view.offset,frame.maxOffset);
    const ansi=(row,col)=>CSI+row+';'+col+'H';
    const plane=frame.lines.map((text,i)=>{
      const style=frame.styles[i], end=frame.styleEnds[i], iconTone=frame.iconTones?.[i];
      if(!resized&&previous?.lines[i]===text&&previous?.styles[i]===style&&previous?.styleEnds[i]===end&&
        previous?.iconTones?.[i]===iconTone)return '';
      let presented=text;
      if(color&&style==='logo'){
        const info=text.slice(logoGutter);
        presented='  '+logo[i-1].colored+'   '+(info?CSI+ansiStyle[i===1?'accent':'muted']+info+resetStyle:'');
      }else if(color&&style==='slashDraft'){
        const match=slashToken.exec(text);
        if(match)presented=match[1]+CSI+ansiStyle.accent+match[2]+resetStyle+text.slice(match[0].length);
      }else if(color&&style==='markdown'){
        presented=text.replace(/(?<![\\*])\*\*(?!\*)(.+?)(?<![\\*])\*\*(?!\*)|(?<![\\`])`(?!`)([^`]+)(?<!\\)`(?!`)/g,
          (_,bold,code)=>CSI+(bold===undefined?ansiStyle.code:'1m')+(bold??code)+resetStyle);
      }else if(color&&iconTone){
        const prefix=text.slice(0,2), icon=text.slice(2,3), label=text.slice(3,end), meta=text.slice(end);
        presented=(prefix.startsWith('❯')?CSI+ansiStyle.accent+prefix+resetStyle:prefix)+
          CSI+ansiStyle[iconTone]+icon+resetStyle+CSI+ansiStyle[style]+label+resetStyle+
          (meta?CSI+ansiStyle.muted+meta+resetStyle:'');
      }else if(color&&text&&(ansiStyle[style]||style==='plain'&&end!==undefined)){
        if(style==='user'){
          const padding=' '.repeat(Math.max(0,Math.min(360,output.columns||80)-1-cells(text)));
          const match=slashToken.exec(text);
          const body=match?match[1]+CSI+userAccent+match[2]+CSI+'22;'+ansiStyle.user+text.slice(match[0].length):text;
          presented=CSI+ansiStyle.user+body+padding+resetStyle;
        }else if(end===undefined||style==='muted')presented=CSI+ansiStyle[style]+text+resetStyle;
        else{
          const head=text.slice(0,end), tail=text.slice(end);
          presented=(style==='plain'?head:head?CSI+ansiStyle[style]+head+resetStyle:'')+
            (tail?CSI+ansiStyle.muted+tail+resetStyle:'');
        }
      }
      return ansi(i+1,1)+presented+CSI+'K';
    }).join('');
    output.write(CSI+'?25l'+(resized?CSI+'2J':'')+plane+ansi(frame.row,frame.column)+
      (pending?.kind==='pick'&&!pending.searchable?'':CSI+'?25h'));
  }
  function append(text,{tone='notice',details=[],view='main'}={},tool){
    const transcript=getView(view), {entries}=transcript;
    const body=scrub(text);
    const display=body.length>displayLimit?body.slice(0,displayLimit)+truncation:body;
    const entry={text:display,tone,tool,details:Array.isArray(details)?details.slice(0,12).map(text=>scrub(text).slice(0,1500)):[]};
    entry.weight=display.length+entry.details.reduce((total,detail)=>total+detail.length,0);
    const previous=tool&&entries.find(entry=>entry.tool&&entry.tool.id===tool.id);
    if(previous){
      tool.startedAt=previous.tool.startedAt;
      if(previous.tool.status!=='running'&&tool.status!=='running')tool.finishedAt=previous.tool.finishedAt;
      transcript.entryLength-=previous.weight;
      Object.assign(previous,entry);
    }else{
      if(transcript.offset>0){
        const gap=tone==='tool'&&entries.at(-1).tone==='tool'?0:1;
        transcript.offset+=gap+rowsFor(entry,Math.min(360,Math.max(2,output.columns||80))-1).length;
      }
      entries.push(entry);
    }
    transcript.entryLength+=entry.weight;
    trimEntries(transcript);
    paint();
  }
  function upsertTool(id,{status='running',label,summary='',preview='',details=[],view='main'}){
    const now=Date.now();
    append(line(label)+(summary?'  '+line(summary):''),{tone:'tool',details,view},{id,status,preview:line(preview),startedAt:now,finishedAt:now});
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
    }
  }
  function streamStart({tone='assistant',prefix='',view='main'}={}){
    const transcript=getView(view);
    if(view==='main')header.streaming=true;
    append(prefix,{tone,view});
    transcript.stream=transcript.entries.at(-1);
    transcript.streamText=transcript.stream.text;
    transcript.streamCR=String(prefix).endsWith('\r');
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
    transcript.streamText=body.length>displayLimit?body.slice(0,displayLimit)+truncation:body;
    streamTimer??=setTimeout(paint,16);
  }
  function streamEnd({view='main'}={}){
    const transcript=getView(view);
    if(view==='main')header.streaming=false;
    paint();
    transcript.stream=null;transcript.streamText='';transcript.streamCR=false;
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
  function key(token){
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
    if(token===CSI+'5~'){view.offset=Math.min(frame.maxOffset,view.offset+Math.max(1,(output.rows||24)-9));return;}
    if(token===CSI+'6~'){view.offset=Math.max(0,view.offset-Math.max(1,(output.rows||24)-9));return;}
    const wheel=/^\x1b\[<(64|65);\d+;\d+M$/.exec(token);
    if(wheel){view.offset=Math.max(0,Math.min(frame.maxOffset,view.offset+(wheel[1]==='64'?3:-3)));return;}
    if(!pending&&!busy)return;
    if(kind==='pick'){
      if(token===CSI+'A')pending.selected=Math.max(0,pending.selected-1);
      else if(token===CSI+'B')pending.selected=Math.max(0,Math.min(pending.selected+1,pending.choices.length-1));
      else if(token==='\r'){
        const item=pending.choices[pending.selected];
        if(item)settle(item.value);
      }else if(pending.searchable){
        if(token==='\x7f'||token==='\b')pending.query=clusters(pending.query).slice(0,-1).join('');
        else if(!/[\u0000-\u001f\u007f-\u009f]/u.test(token))pending.query=(pending.query+scrub(token)).slice(0,10000);
        else return;
        pending.choices=pending.items.filter(({label,description,searchText})=>fuzzy(pending.query,`${label} ${description??''} ${searchText??''}`));
        pending.selected=0;
      }else if(clusters(token).length===1){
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
        if(token===CSI+'A'){agentNav--;return;}
        if(token===CSI+'B'){agentNav=Math.min(header.agents.length-1,agentNav+1);return;}
        if(token==='\r'){
          const target=header.agents[agentNav];
          agentNav=-1;
          for(const select of selectAgents)select(target.id);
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
          if(pending.echo&&text.trim()&&activeView==='main')append(text,{tone:'user'});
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
    closed=true;clearTimeout(escapeTimer);clearTimeout(streamTimer);clearInterval(spinnerTimer);settle(null);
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
    setHeader(next){
      header={...header,...next};
      agentNav=Array.isArray(header.agents)&&header.agents.length>1?Math.min(agentNav,header.agents.length-1):-1;
      paint();
    },
    append,upsertTool,setActivity,toggleDetails,streamStart,streamDelta,streamEnd,
    setActiveView,
    removeView(viewId){
      if(viewId==='main'||!views.delete(viewId))return;
      if(viewId===activeView)setActiveView('main');
      else paint();
    },
    clear({view='main'}={}){
      const transcript=getView(view);
      transcript.entries.length=0;transcript.entryLength=0;transcript.offset=0;transcript.stream=null;
      transcript.activity=null;
      if(view===activeView)showDetails=false;
      streamEnd({view});
    },
    clearToolDetails(){
      const view=views.get(activeView);
      showDetails=false;
      for(const entry of view.entries)if(entry.details.length){
        view.entryLength-=entry.weight;
        entry.text=entry.text.replace(/ · Ctrl\+O for details$/,'');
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
    pick({title,items,searchable=true,preview,signal}){
      if(closed||signal?.aborted)return Promise.resolve(null);
      if(pending)throw new Error('Darwin TUI is already waiting for input.');
      return new Promise(resolve=>{
        const abort=()=>settle(null);
        const previewText=Array.isArray(preview)?preview.join('\n'):preview;
        pending={kind:'pick',title,items,choices:items,searchable,query:'',selected:0,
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
