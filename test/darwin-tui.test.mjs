import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { canUseDarwinTui, createDarwinTui, renderDarwinFrame } from '../src/darwin-tui.mjs';

class Input extends EventEmitter {
  isTTY=true; isRaw=false; paused=true; transitions=[];
  setRawMode(value){this.isRaw=value;this.transitions.push(value);}
  isPaused(){return this.paused;}
  resume(){this.paused=false;}
  pause(){this.paused=true;}
  send(data){this.emit('data',Buffer.from(data));}
}
class Output extends EventEmitter {
  isTTY=true; columns=88; rows=24; writes=[];
  write(data){this.writes.push(data);}
}
function fixture(t,env={},commands=['/help','/model','/mcp'],files){
  const input=new Input(),output=new Output();
  const tui=createDarwinTui({input,output,commands,files,env});
  t.after(()=>tui.close());
  return {input,output,tui};
}

test('TTY capability uses existing terminal geometry and explicitly rejects dumb and streams',()=>{
  const input=new Input(),output=new Output();
  const supported=TERM=>canUseDarwinTui({input,output,env:{TERM}});
  assert.ok(supported('xterm-256color'));
  assert.ok(!supported('dumb'));
  assert.ok(!supported(undefined));
  output.columns=20;
  assert.ok(!supported('xterm-256color'));
  output.columns=80;input.isTTY=false;
  assert.ok(!supported('xterm-256color'));
});

function terminal(output){
  const height=output.rows||24;
  const rows=Array.from({length:height},()=>[]);
  const scrollback=[];
  let row=0,col=0;
  const writeText=text=>{
    for(const ch of text){
      if(ch==='\r'){col=0;continue;}
      if(ch==='\n'){
        if(row>=height-1){scrollback.push(rows.shift().join(''));rows.push([]);}
        else row++;
        continue;
      }
      if(row>=0&&row<rows.length){
        const cur=rows[row];
        while(cur.length<col)cur.push(' ');
        cur[col]=ch;
        col++;
      }
    }
  };
  for(const part of output.writes.join('').split(/(\x1b\[[0-?]*[ -/]*[@-~])/u)){
    if(!part)continue;
    if(part==='\x1b[2J'){for(let i=0;i<rows.length;i++)rows[i]=[];continue;}
    if(part==='\x1b[3J'){scrollback.length=0;continue;}
    if(part==='\x1b[H'){row=0;col=0;continue;}
    const position=/^\x1b\[(\d+);(\d+)H$/.exec(part);
    if(position){row=Math.max(0,Math.min(height-1,+position[1]-1));col=Math.max(0,+position[2]-1);continue;}
    const move=/^\x1b\[(\d*)([ABCD])$/.exec(part);
    if(move){
      const n=move[1]?+move[1]:1;
      if(move[2]==='A')row=Math.max(0,row-n);
      else if(move[2]==='B')row=Math.min(height-1,row+n);
      else if(move[2]==='C')col+=n;
      else if(move[2]==='D')col=Math.max(0,col-n);
      continue;
    }
    if(part==='\x1b[K'||part==='\x1b[0K'){
      if(row>=0&&row<rows.length)rows[row]=rows[row].slice(0,col);
      continue;
    }
    if(part==='\x1b[J'||part==='\x1b[0J'){
      if(row>=0&&row<rows.length){
        rows[row]=rows[row].slice(0,col);
        for(let i=row+1;i<rows.length;i++)rows[i]=[];
      }
      continue;
    }
    if(part.startsWith('\x1b'))continue;
    writeText(part);
  }
  const rendered=rows.map(cells=>cells.join(''));
  return {rows:rendered,scrollback,all:[...scrollback,...rendered],row,col};
}
function screen(output){
  const rows=terminal(output).rows;
  let end=rows.length;
  while(end>0&&rows[end-1]==='')end--;
  return rows.slice(0,end);
}

test('primary-screen inline viewport paints a tight header, transcript and physical footer through resize',async t=>{
  const {input,output,tui}=fixture(t);
  tui.setHeader({cwd:'/Users/demo/project/demo',model:'grok/fixture',mode:'Read only',version:'0.1',metaSummary:'45 个技能 · 0 个 MCP'});
  const answer=tui.question('Your goal',{kind:'compose'});
  const initial=screen(output);
  assert.equal(initial[0],'');
  assert.deepEqual(initial.slice(1,6).map(row=>row.slice(17)),['Darwin CLI 0.1','grok/fixture · 45 个技能 · 0 个 MCP',
    '~/project/demo','● Read only · Shift+Tab switch mode','/tea · /deliver · /fix · /setting · /help']);
  assert.equal(initial.at(-4),'─'.repeat(87));
  assert.equal(initial.at(-3),'❯ Type a task or / for commands…');
  assert.equal(initial.at(-2),initial.at(-4));
  assert.match(initial.at(-1),/^● Read only  ·  grok\/fixture  ·  ~\/project\/demo  +Ctrl\+O details$/);
  assert.doesNotMatch(initial.join('\n'),/Your goal|Ctrl-J|PgUp/);
  const writes=output.writes.join('');
  assert.match(writes,/\x1b\[38;5;245m❯ Type a task or \/ for commands…\x1b\[0m/);
  assert.match(writes,/\x1b\[1;38;5;111mDarwin CLI 0\.1\x1b\[0m/);
  for(const rgb of ['8;25;46','235;98;27','198;64;16','245;224;201','11;26;45','251;152;62','205;99;32'])
    assert.match(writes,new RegExp(`(?:38|48);2;${rgb}(?:;|m)`));
  tui.append('one-role-body\x1b[2J',{tone:'assistant'});
  tui.append('two-tool-body',{tone:'tool'});
  tui.append('three-tool-body',{tone:'tool'});
  const active=screen(output);
  assert.deepEqual(active.slice(0,5),['◆ Darwin · ~/project/demo','◆ one-role-body�[2J','','  two-tool-body','  three-tool-body']);
  assert.doesNotMatch(active.join('\n'),/Darwin CLI|[▀▄█]/);
  assert.equal(active.at(-3),initial.at(-3));
  assert.equal(active.at(-1),initial.at(-1));
  input.send('你好');
  assert.match(output.writes.at(-1),/❯ 你好/);
  assert.doesNotMatch(output.writes.at(-1),/\x1b\[38;5;245m❯ 你好/);
  assert.doesNotMatch(screen(output).join('\n'),/Type a task or/);
  input.send('\n');input.send('保留第二行');
  for (const [columns,rows] of [[48,12],[32,8],[110,30]]) {
    output.columns=columns;output.rows=rows;output.emit('resize');
    const frame=screen(output);
    assert.match(frame.at(-1),/Read only.*grok\/fixture/);
    assert.equal(frame.at(-2),'─'.repeat(columns-1));
    assert.match(frame.join('\n'),/保留第二行/);
  }
  input.send('\r');
  assert.equal(await answer,'你好\n保留第二行');
  tui.close();
  const all=output.writes.join('');
  assert.doesNotMatch(all,/\x1b\[\?1049[hl]/);
  assert.doesNotMatch(all,/\x1b\[\?1000h/);
  assert.doesNotMatch(all,/\x1b\[\?1007[slr]/);
  assert.match(all,/\x1b\[\?2004h/);
  assert.match(all,/\x1b\[\?2004l/);
  assert.equal(input.isRaw,false);
  assert.equal(input.paused,true);
  assert.deepEqual(input.transitions,[true,false]);
});

test('five 12-cell logo rows fit at 12 rows, compact the home path and fall back at 11 rows',()=>{
  const header={cwd:homedir()+'/projects/demo',mode:'Plan'};
  const compact=renderDarwinFrame({columns:48,rows:12,header});
  assert.equal(compact.lines.length,12);
  assert.equal(compact.lines[0],'');
  assert.ok(compact.lines.slice(1,6).every(row=>/^ {2}[▀▄█ ]{12} {3}/.test(row)));
  assert.deepEqual(compact.lines.slice(1,5).map(row=>row.slice(17)),['Darwin CLI 0.1.0','No model selected','~/projects/demo','● Plan · Shift+Tab switch mode']);
  assert.doesNotMatch(compact.lines.join('\n'),/\x1b/);
  assert.equal(compact.lines[compact.row-1],'❯ Type a task or / for commands…');
  const short=renderDarwinFrame({columns:48,rows:11,header});
  assert.equal(short.lines[0],'◆ Darwin · ~/projects/demo');
  assert.doesNotMatch(short.lines.join('\n'),/[▀▄█]|Darwin CLI/);
});

test('approval can scroll all exact details without moving footer or clipping long content',async t=>{
  const {input,output,tui}=fixture(t);
  output.columns=48;output.rows=12;output.emit('resize');
  const details=['EXACT START',...Array.from({length:35},(_,i)=>'line '+i+' detail'),'EXACT END'].join('\n');
  let settled=false;
  const answer=tui.question(details,{kind:'approval'}).then(value=>{settled=true;return value;});
  assert.match(screen(output).join('\n'),/EXACT END/);
  assert.match(screen(output).join('\n'),/PgUp/);
  for(let i=0;i<20;i++)input.send('\x1b[5~');
  assert.match(screen(output).join('\n'),/EXACT START/);
  assert.doesNotMatch(screen(output).join('\n'),/EXACT END/);
  for(let i=0;i<20;i++)input.send('\x1b[6~');
  assert.match(screen(output).join('\n'),/EXACT END/);
  assert.equal(settled,false);
  input.send('yes\r');assert.equal(await answer,'yes');
});

test('command menu and grapheme-width-aware cursor share the active footer',async t=>{
  const commands=[{name:'/model',description:'选择模型'},['/mcp','查看工具'],'/plan','/tea','/deliver','/fix','/help'];
  assert.deepEqual(renderDarwinFrame({draft:['/','m'],commands}).suggestions,['/model','/mcp']);
  const panel=renderDarwinFrame({draft:'/',commands});
  assert.deepEqual(panel.suggestions,['/model','/mcp','/plan','/tea','/deliver','/fix','/help']);
  const hint='  1–6/7 · ↑↓ select · Tab complete · Esc close';
  const menu=panel.lines.slice(panel.lines.indexOf(hint)-6,panel.lines.indexOf(hint));
  assert.equal(menu[0].indexOf('选择模型'),menu[1].indexOf('查看工具'));
  assert.match(menu[2],/Toggle Plan mode/);
  assert.ok(panel.lines.includes(hint));
  assert.equal(panel.lines[panel.row-1],'❯ /');
  const minimal=renderDarwinFrame({rows:12,columns:48,header:{model:'local',mode:'Plan'},draft:'/',commands});
  assert.equal(minimal.lines.length,12);
  assert.equal(minimal.lines[minimal.row-1],'❯ /');
  assert.ok(minimal.lines.includes('  1–1/7 · ↑↓ select · Tab complete · Esc close'));
  const narrow=renderDarwinFrame({rows:8,draft:'/m',commands});
  assert.deepEqual(narrow.lines.filter(row=>row.includes('Tab')),['❯ /model  ·  1/2  ·  ↑↓ · Tab · Esc']);
  const unicode=renderDarwinFrame({columns:20,draft:['你','e\u0301','🐦'],caret:3});
  assert.equal(unicode.column,8);
  const {input,output,tui}=fixture(t,{},commands);
  const answer=tui.question('');
  input.send('/mode');
  assert.match(output.writes.at(-1),/\x1b\[1;38;5;111m❯ \/model\x1b\[0m\x1b\[38;5;245m +选择模型/);
  input.send('\t');
  input.send('\r');
  assert.equal(await answer,'/model ');
});

test('slash and @file completion menus scroll past six items with arrows and PageDown/PageUp',async t=>{
  const commands=Array.from({length:15},(_,i)=>({name:`/cmd${String(i+1).padStart(2,'0')}`,description:`命令 ${i+1}`}));
  const files=Array.from({length:10},(_,i)=>`src/file-${String(i+1).padStart(2,'0')}.mjs`);
  const {input,output,tui}=fixture(t,{},commands,()=>files);
  const first=tui.question('');
  input.send('/');
  let visible=screen(output).join('\n');
  assert.match(visible,/1–6\/15 · ↑↓ select · Tab complete · Esc close/);
  assert.match(visible,/^❯ \/cmd01/m);
  assert.doesNotMatch(visible,/\/cmd07/);

  // Down arrow scrolls past the 6th item onto /cmd07 and /cmd08.
  input.send('\x1b[B'.repeat(6));
  visible=screen(output).join('\n');
  assert.match(visible,/2–7\/15 · ↑↓ select · Tab complete · Esc close/);
  assert.match(visible,/^❯ \/cmd07 +命令 7$/m);
  assert.doesNotMatch(visible,/\/cmd01/);

  // Up arrow moves smoothly within the visible window before shifting upward.
  input.send('\x1b[A');
  visible=screen(output).join('\n');
  assert.match(visible,/2–7\/15 · ↑↓ select · Tab complete · Esc close/);
  assert.match(visible,/^❯ \/cmd06 +命令 6$/m);

  // PageDown flips to a later page and PageUp flips back cleanly.
  input.send('\x1b[6~');
  visible=screen(output).join('\n');
  assert.match(visible,/8–13\/15 · ↑↓ select · Tab complete · Esc close/);
  assert.match(visible,/^❯ \/cmd12 +命令 12$/m);
  input.send('\x1b[6~');
  visible=screen(output).join('\n');
  assert.match(visible,/10–15\/15 · ↑↓ select · Tab complete · Esc close/);
  assert.match(visible,/^❯ \/cmd15 +命令 15$/m);
  input.send('\x1b[5~');
  visible=screen(output).join('\n');
  assert.match(visible,/4–9\/15 · ↑↓ select · Tab complete · Esc close/);
  assert.match(visible,/^❯ \/cmd09 +命令 9$/m);
  input.send('\r');
  assert.equal(await first,'/cmd09');

  // @file mention completion also scrolls beyond six matches.
  const second=tui.question('');
  input.send('@file-');
  assert.match(screen(output).join('\n'),/1–6\/10 · ↑↓ select/);
  input.send('\x1b[6~\r');
  input.send('\r');
  assert.equal(await second,'@src/file-07.mjs ');
});

test('slash menu arrows select without recalling history and Enter respects takesArg',async t=>{
  const commands=['/help',{name:'/tea',description:'输入主题',takesArg:true},{name:'/test',description:'查看测试',takesArg:false}];
  const {input,output,tui}=fixture(t,{},commands);
  const past=tui.question('',{echo:false});
  input.send('previous prompt\r');assert.equal(await past,'previous prompt');
  const first=tui.question('');
  input.send('/\x1b[B');
  assert.match(screen(output).join('\n'),/^❯ \/tea +输入主题$/m);
  input.send('\x1b[A\x1b[B\x1b[B\r');
  assert.equal(await first,'/test');

  let submitted=false;
  const second=tui.question('').then(value=>{submitted=true;return value;});
  input.send('/\x1b[B\x1b[Bt');
  assert.match(screen(output).join('\n'),/^❯ \/tea +输入主题$/m);
  input.send('\r');await Promise.resolve();
  assert.equal(submitted,false);
  assert.match(screen(output).join('\n'),/^❯ \/tea $/m);
  input.send('主题\r');assert.equal(await second,'/tea 主题');

  const third=tui.question('');
  input.send('/t\x1b[B\t\r');assert.equal(await third,'/test ');
  const legacy=tui.question('');
  input.send('/h\r');assert.equal(await legacy,'/help');
});

test('file menu fuzzily completes the token at the caret without submitting the draft',async t=>{
  const {input,output,tui}=fixture(t,{},[],()=>['src/darwin-tui.mjs','src/darwin-runtime.mjs','docs/readme.md']);
  let submitted=false;
  const answer=tui.question('').then(value=>{submitted=true;return value;});
  input.send('查看 @sdrm 尾部\x1b[D\x1b[D\x1b[D');
  assert.match(screen(output).join('\n'),/^❯ src\/darwin-tui\.mjs$/m);
  input.send('\x1b[B\r');await Promise.resolve();
  assert.equal(submitted,false);
  assert.match(screen(output).join('\n'),/^❯ 查看 @src\/darwin-runtime\.mjs 尾部$/m);
  input.send('\r');assert.equal(await answer,'查看 @src/darwin-runtime.mjs 尾部');

  const fromLineStart=tui.question('');
  input.send('@docs/rme\t\r');assert.equal(await fromLineStart,'@docs/readme.md ');
  const notAToken=tui.question('');
  input.send('name@rdme\r');assert.equal(await notAToken,'name@rdme');
});

test('picker keeps history visible, paints a bounded diff preview and scrolls the option list',async t=>{
  const {input,output,tui}=fixture(t);
  tui.append('prior work',{tone:'assistant'});
  const items=Array.from({length:10},(_,i)=>({value:`v${i}`,label:`Option ${i}`,description:`Choice ${i}`,badge:i===0?'local':undefined}));
  const answer=tui.pick({title:'Choose an option',items,preview:['git diff','+new','-old','four','five','six','never shown']});
  const lines=screen(output);
  assert.match(lines.join('\n'),/^◆ prior work$/m);
  assert.match(output.writes.at(-1),/\x1b\[1;38;5;111mChoose an option\x1b\[0m/);
  assert.match(output.writes.at(-1),/\x1b\[38;5;78m  \+new\x1b\[0m/);
  assert.match(output.writes.at(-1),/\x1b\[38;5;203m  -old\x1b\[0m/);
  assert.doesNotMatch(lines.join('\n'),/never shown|Type a task or/);
  assert.match(lines.join('\n'),/^❯ Option 0  \[local\] +Choice 0$/m);
  assert.equal(lines.find(row=>row.includes('Choice 0')).indexOf('Choice'),lines.find(row=>row.includes('Choice 1')).indexOf('Choice'));
  assert.equal(lines.filter(row=>/^[❯ ] Option /.test(row)).length,8);
  assert.match(lines.join('\n'),/1–8\/10/);
  input.send('\x1b[B'.repeat(9));
  assert.match(screen(output).join('\n'),/^❯ Option 9/m);
  assert.match(screen(output).join('\n'),/3–10\/10/);
  input.send('\x1b[A\r');assert.equal(await answer,'v8');
});

test('picker filters labels and descriptions, supports Backspace and cancels locally',async t=>{
  const {input,output,tui}=fixture(t);
  const items=[{value:'one',label:'Alpha'},{value:'two',label:'Beta',description:'Repository'}];
  const answer=tui.pick({title:'Search',items,preview:'preview line'});
  input.send('rpyz');assert.match(screen(output).join('\n'),/No matching options/);
  input.send('\x7f');
  assert.match(screen(output).join('\n'),/^Filter: rpy\n\n❯ Beta +Repository\n\n  ↑↓ select/m);
  assert.equal(screen(output).at(-1),'─'.repeat(output.columns-1));
  assert.doesNotMatch(screen(output).join('\n'),/Alpha/);
  input.send('\r');assert.equal(await answer,'two');

  const escaped=tui.pick({title:'Search',items});
  input.send('apa');assert.match(screen(output).join('\n'),/^❯ Alpha$/m);
  input.send('\x1b');await wait(60);assert.equal(await escaped,null);
  const interrupted=tui.pick({title:'Cancel',items});
  let interrupts=0;tui.onInterrupt(()=>interrupts++);
  input.send('\x03');assert.equal(await interrupted,null);assert.equal(interrupts,0);
  const controller=new AbortController();
  const aborted=tui.pick({title:'Cancel',items,signal:controller.signal});
  controller.abort();assert.equal(await aborted,null);
});

test('non-searchable picker accepts case-insensitive single keys immediately, but not pasted keys',async t=>{
  const {input,output,tui}=fixture(t);
  const items=[{key:'y',value:'yes',label:'Yes'},{key:'a',value:'always',label:'Always'},{key:'n',value:'no',label:'No'}];
  for(const [key,value] of [['Y','yes'],['a','always'],['N','no']]){
    const answer=tui.pick({title:'Permit?',items,searchable:false});
    assert.match(screen(output).join('\n'),/y\/a\/n direct/);
    assert.doesNotMatch(screen(output).join('\n'),/Filter:/);
    input.send('\x1b[200~n\x1b[201~\r');
    assert.match(screen(output).join('\n'),/Permit\?/);
    input.send(key);assert.equal(await answer,value);
  }
  const steered=[];
  tui.onSteer(text=>steered.push(text));
  tui.setHeader({state:'Running'});
  input.send('unsent draft');
  const answer=tui.pick({title:'Permit?',items,searchable:false});
  input.send('y\r');assert.equal(await answer,'yes');
  assert.deepEqual(steered,[]);
  assert.match(screen(output).join('\n'),/^❯ unsent draft$/m);
});

test('picker mutes both descriptions, fits long labels with badges and filters by searchText',async t=>{
  const {input,output,tui}=fixture(t,{COLORFGBG:'15;0'});
  const id='de189fb2-bae6-45b7-b907-651b9bc52202', longLabel='一条很长的会话标题'.repeat(3);
  const answer=tui.pick({title:'恢复会话',items:[
    {value:'recent',label:'近期会话',description:'2026-11-26 08:00'},
    {value:id,label:longLabel,badge:'当前',description:'2026-11-25 18:30',searchText:id},
  ]});
  const painted=output.writes.at(-1);
  assert.match(painted,/\x1b\[1;38;5;111m❯ 近期会话\x1b\[0m\x1b\[38;5;245m +2026-11-26 08:00\x1b\[0m/);
  assert.ok(painted.includes(`  ${longLabel}  [当前]\x1b[38;5;245m  2026-11-25 18:30\x1b[0m`));

  output.columns=48;output.emit('resize');
  const narrow=screen(output).join('\n');
  assert.match(narrow,/^  一条很长的会话标题…  \[当前\] +2026-11-25 18:30$/m);
  assert.ok(!narrow.includes(longLabel));

  input.send(id);
  const filtered=screen(output).join('\n');
  assert.ok(filtered.includes(`Filter: ${id}`));
  assert.match(filtered,/^❯ .*\[当前\].*2026-11-25 18:30$/m);
  assert.doesNotMatch(filtered,/近期会话/);
  input.send('\r');assert.equal(await answer,id);
});

test('bracketed multiline paste cannot send a goal or approve even when split across chunks',async t=>{
  const {input,tui}=fixture(t);
  let sent=false;
  const text=tui.question('').then(value=>{sent=true;return value;});
  for(const chunk of ['\x1b[20','0~起始\r\n','末尾\x1b[20','1~\r\x1b[Z'])input.send(chunk);
  await Promise.resolve();
  assert.equal(sent,false);
  input.send('\r');
  assert.equal(await text,'起始\n末尾');

  let approved=false;
  const yes=tui.question('是否允许发送？',{kind:'approval'}).then(value=>{approved=true;return value;});
  input.send('\x1b[200~yes\r\x1b[201~\r');
  await Promise.resolve();
  assert.equal(approved,false);
  input.send('yes\r');
  assert.equal(await yes,'yes');
});

test('Esc declines approval, Ctrl+C clears draft before exiting, and close aborts wait',async t=>{
  const {input,output,tui}=fixture(t);
  let interruptions=0;
  tui.onInterrupt(()=>interruptions++);
  const approval=tui.question('写入前检查完整差异',{kind:'approval'});
  input.send('yes');input.send('\x1b');
  await wait(60);
  assert.equal(await approval,null);
  assert.equal(interruptions,0);
  const next=tui.question('目标');
  input.send('draft');input.send('\x03');
  assert.equal(interruptions,0);
  assert.ok(!output.writes.at(-1).includes('draft'));
  input.send('\x03');
  assert.equal(await next,null);
  assert.equal(interruptions,1);
  const controller=new AbortController();
  const aborted=tui.question('完全独立的等待',{signal:controller.signal});
  controller.abort();
  assert.equal(await aborted,null);
  const closed=tui.question('关闭');
  tui.close();
  assert.equal(await closed,null);
  assert.equal(input.listenerCount('data'),0);
  assert.equal(output.listenerCount('resize'),0);
});


const python=['/usr/bin/python3','/usr/local/bin/python3'].find(existsSync);
const ptyExit=String.raw`
import os, pty, subprocess, sys, select, termios, fcntl, struct, time
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
initial = termios.tcgetattr(slave)
node = subprocess.Popen(sys.argv[1:3] + [sys.argv[3]], stdin=slave, stdout=slave, stderr=slave)
payload = bytes.fromhex(sys.argv[4])
observed = b''
wrote = False
deadline = time.monotonic() + 4
try:
    while time.monotonic() < deadline:
        if select.select([master], [], [], .05)[0]:
            observed += os.read(master, 65536)
            if not wrote and '❯ Type a task or / for commands…'.encode() in observed:
                assert not termios.tcgetattr(slave)[3] & termios.ICANON, 'not raw while waiting'
                os.write(master, payload)
                wrote = True
        if node.poll() is not None:
            while select.select([master], [], [], 0)[0]:
                observed += os.read(master, 65536)
            break
    assert wrote, 'terminal never showed active composer'
    assert node.poll() == 0, 'terminal did not exit after close'
    assert termios.tcgetattr(slave) == initial, 'tty mode not restored'
    assert b'\x1b[?2004h' in observed and b'\x1b[?2004l' in observed, 'bracketed paste not restored'
    assert b'\x1b[?1000h' not in observed, 'mouse capture should stay off so native terminal selection and copy work'
    assert b'\x1b[?1007l' not in observed, 'primary screen should not toggle alternate scroll mode'
    assert b'\x1b[?1049h' not in observed and b'\x1b[?1049l' not in observed, 'primary screen should stay out of alternate buffer so native scrollback works'
    assert observed.endswith(b'\x1b[?25h'), 'cursor not visible after exit'
finally:
    if node.poll() is None: node.kill()
    node.wait()
    os.close(slave)
    os.close(master)
`;
test('real PTY ordinary and Ctrl-D exits restore terminal modes and release the process',{skip:!python||process.platform==='win32'},()=>{
  const module=new URL('../src/darwin-tui.mjs',import.meta.url).href;
  const child=`import {createDarwinTui} from ${JSON.stringify(module)};
    const tui=createDarwinTui();
    try {
      const answer=await tui.question('darwin-pty-marker');
      if(answer!==null && answer!=='/quit') process.exitCode=2;
    } finally {tui.close();}`;
  for(const payload of ['2f717569740d','04']){
    const result=spawnSync(python,['-I','-c',ptyExit,process.execPath,'-e',child,payload],{encoding:'utf8',timeout:6500});
    assert.equal(result.status,0,result.stderr||result.error?.message);
  }
});

test('restores a draft only in the next composer and keeps it editable after local selection is cancelled',async t=>{
  const {input,output,tui}=fixture(t);
  const select=tui.question('切换项目',{kind:'select',draft:'should not select'});
  assert.ok(!output.writes.at(-1).includes('should not select'));
  input.send('\x1b');await wait(60);
  assert.equal(await select,null);
  const resumed=tui.question('目标',{kind:'compose',draft:'保留的草稿'});
  assert.match(output.writes.at(-1),/保留的草稿/);
  input.send('\x7f新\r');
  assert.equal(await resumed,'保留的草新');
  const approval=tui.question('应用此修改？',{kind:'approval',draft:'yes'});
  input.send('\r');
  assert.equal(await approval,'');
  const next=tui.question('目标',{kind:'compose',draft:'x'.repeat(11000)});
  input.send('\r');
  assert.equal((await next).length,10000);
});


test('unsent proposal can opt out of history echo until the adapter commits consent',async t=>{
  const {input,output,tui}=fixture(t);
  const pending=tui.question('Composer',{echo:false});
  input.send('unapproved-draft\r');
  assert.equal(await pending,'unapproved-draft');
  assert.doesNotMatch(screen(output).join('\n'),/unapproved-draft/);
  tui.append('unapproved-draft',{tone:'user'});
  assert.equal(screen(output).filter(row=>row.includes('unapproved-draft')).length,1);
});

test('NO_COLOR disables composer ANSI tones without changing geometry or edit behavior',async t=>{
  const {input,output,tui}=fixture(t,{NO_COLOR:'1'});
  tui.setHeader({cwd:'/Users/demo/projects/darwin'});
  const result=tui.question('Ignored heading');
  assert.doesNotMatch(output.writes.join(''),/\x1b\[[\d;]*m/);
  const visible=screen(output);
  assert.match(visible[1],/^ {2}[▀▄█ ]{12} {3}Darwin CLI 0\.1\.0$/);
  assert.equal(visible[3].slice(17),'~/projects/darwin');
  assert.equal(visible.at(-3),'❯ Type a task or / for commands…');
  input.send('内容\r');
  assert.equal(await result,'内容');
});

test('slash commands and skill names use the theme accent in drafts and user messages',async t=>{
  for(const [env,blue,bg,fg] of [
    [{COLORFGBG:'0;15'},62,254,234],
    [{COLORFGBG:'15;0'},111,237,255],
    [{NO_COLOR:'1'}],
  ]){
    const {input,output,tui}=fixture(t,env,[]);
    const reset='\x1b[0m', shade=`48;5;${bg};38;5;${fg}m`, accent=`1;38;5;${blue}m`;
    for(const [token,tail] of [['/clarify',' 帮我梳理'],['/skill clarify',' 帮我梳理'],['','普通文字 /clarify']]){
      const text=token+tail, prompt='❯ '+text;
      const answer=tui.question('');
      input.send(text);
      const draft=blue&&token?`❯ \x1b[${accent}${token}${reset}${tail}`:prompt;
      assert.ok(output.writes.at(-1).includes(draft+'\x1b[K'),draft);
      assert.equal(screen(output).at(-3),prompt);

      const beforeSubmit=output.writes.length;
      input.send('\r');
      assert.equal(await answer,text);
      const bubble=blue&&token?`\x1b[${shade}❯ \x1b[48;5;${bg};${accent}${token}\x1b[22;${shade}${tail}`:
        blue?`\x1b[${shade}${prompt}`:prompt;
      assert.ok(output.writes.slice(beforeSubmit).join('').includes(bubble),bubble);
      assert.ok(screen(output).some(row=>row.trimEnd()===prompt));
    }
    if(env.NO_COLOR)assert.doesNotMatch(output.writes.join(''),/\x1b\[[\d;]*m/);
  }
});

test('elevated scope and active confirmation still have a contextual permission row',async t=>{
  const {tui,output,input}=fixture(t);
  tui.setHeader({cwd:'/repo/worktree',model:'fixture/local',mode:'Git worktree',permissions:'Tracked Git files only · Confirm each write'});
  const draft=tui.question('输入任务');
  assert.match(screen(output).at(-1),/Confirm each write/);
  input.send('review\r');
  assert.equal(await draft,'review');
  const approval=tui.question('精确文件范围',{kind:'approval'});
  const active=screen(output).join('\n');
  assert.match(active,/精确文件范围/);
  assert.match(active,/Confirm · Esc decline/);
  assert.match(active,/Confirm each write/);
  input.send('no\r');
  assert.equal(await approval,'no');
});

test('footer shows full session UUID when wide, short session ID on medium/narrow screens, and stays clean when ultra-narrow',()=>{
  const sessionId='de189fb2-bae6-45b7-b907-651b9bc52202';
  const shortId=sessionId.slice(0,8);
  const header={mode:'Plan',model:'fixture/local',context:'ctx 18%',cwd:'/Users/demo/workspace/projects/demo',canCyclePermission:true,sessionId};
  const wide=renderDarwinFrame({columns:160,rows:30,header});
  assert.match(wide.lines.at(-1),new RegExp(`^● Plan  ·  fixture/local  ·  ctx 18%  ·  ~/workspace/projects/demo  ·  ${sessionId}  +Shift\\+Tab mode  ·  Ctrl\\+O details$`));
  assert.ok(wide.lines.slice(1,6).join('\n').includes(`· ${sessionId}`));
  assert.ok(!wide.lines.at(-1).includes('session '));
  const compactWide=renderDarwinFrame({columns:132,rows:30,header});
  assert.match(compactWide.lines.at(-1),new RegExp(`^● Plan  ·  fixture/local  ·  ctx 18%  ·  ~/…/demo  ·  ${sessionId}  +Shift\\+Tab mode  ·  Ctrl\\+O details$`));
  const mediumShort=renderDarwinFrame({columns:124,rows:30,header});
  assert.match(mediumShort.lines.at(-1),new RegExp(`^● Plan  ·  fixture/local  ·  ctx 18%  ·  ~/workspace/projects/demo  ·  ${shortId}  +Shift\\+Tab mode  ·  Ctrl\\+O details$`));
  const longModelHeader={...header,model:'magpie/jarvisai/gpt-6.1-sol (high)',cwd:'/Users/demo/project/trs'};
  const medium=renderDarwinFrame({columns:140,rows:30,header:longModelHeader});
  assert.match(medium.lines.at(-1),new RegExp(`^● Plan  ·  magpie/jarvisai/gpt-6\\.1-sol \\(high\\)  ·  ctx 18%  ·  ~/project/trs  ·  ${shortId}  +Shift\\+Tab mode  ·  Ctrl\\+O details$`));
  const narrow=renderDarwinFrame({columns:52,rows:25,header});
  assert.equal(narrow.lines.at(-1),`● Plan  ·  fixture/local  ·  ctx 18%  ·  ${shortId}`);
  const ultraNarrow=renderDarwinFrame({columns:26,rows:14,header});
  assert.ok(!ultraNarrow.lines.at(-1).includes(shortId));
  const withEntry=renderDarwinFrame({columns:132,rows:24,header,entries:[{text:'hello',tone:'user'}]});
  assert.equal(withEntry.lines[0],`◆ Darwin · ~/workspace/projects/demo · ${sessionId}`);
  const v7='01a29726-29e3-7724-aba1-42ee556a56cb';
  const v7Medium=renderDarwinFrame({columns:140,rows:30,header:{...longModelHeader,sessionId:v7}});
  assert.match(v7Medium.lines.at(-1),/·  556a56cb  +Shift\+Tab mode  ·  Ctrl\+O details$/);
});

test('transcript visually separates user, model, tools and non-persistent pending state',t=>{
  const {tui,output}=fixture(t,{COLORFGBG:'0;15'});
  tui.setHeader({cwd:'/repo/demo',model:'fixture/local',mode:'Chat only',state:'Working'});
  tui.append('用户提问',{tone:'user'});
  tui.setHeader({modelPending:true});
  let visible=screen(output).join('\n');
  assert.match(visible,/^❯ 用户提问/m);
  assert.match(visible,/Thinking…/);
  assert.doesNotMatch(visible,/^◆ (?!Darwin)/m);
  assert.match(output.writes.join(''),/\x1b\[48;5;254;38;5;234m❯ /);
  tui.setHeader({modelPending:false});
  tui.append('读取返回摘要',{tone:'tool'});
  tui.append('模型答复',{tone:'assistant'});
  visible=screen(output).join('\n');
  assert.doesNotMatch(visible,/Thinking…|工具  |你  |Darwin Darwin/);
  assert.match(visible,/^  读取返回摘要/m);
  assert.match(visible,/^◆ 模型答复/m);
  assert.match(screen(output).at(-1),/^● Chat only  ·  fixture\/local  ·  \/repo\/demo/);
});


test('shows the exact retry ordinal only while an actual request is pending',t=>{
  const {tui,output}=fixture(t);
  tui.setHeader({modelPending:true,modelRetry:{attempt:7,maxRetries:10}});
  assert.match(screen(output).join('\n'),/… Retrying 7\/10/);
  tui.setHeader({modelPending:true,modelRetry:{attempt:11,maxRetries:10}});
  assert.match(screen(output).join('\n'),/Thinking…/);
  tui.setHeader({modelPending:false,modelRetry:null});
  assert.doesNotMatch(screen(output).join('\n'),/Thinking…|Retrying/);
});


test('Shift+Tab works only on the composer; Escape dismisses slash suggestions without discarding the draft',async t=>{
  const {input,output,tui}=fixture(t);
  let cycles=0,stopped;
  tui.onCyclePermission(()=>cycles++);
  tui.onInterrupt(reason=>{stopped=reason;});
  tui.setHeader({canCyclePermission:true,mode:'Read only',cwd:'/scope',model:'fixture/local'});
  const compose=tui.question('');
  assert.match(screen(output).at(-1),/Read only.*Shift\+Tab/);
  input.send('/mo');
  assert.ok(screen(output).includes('  ↑↓ select · Tab complete · Esc close'));
  input.send('\x1b[Z');assert.equal(cycles,0);
  input.send('\x1b');await wait(60);
  assert.match(screen(output).join('\n'),/❯ \/mo/);
  assert.doesNotMatch(screen(output).join('\n'),/Tab complete/);
  input.send('\x1b[Z');assert.equal(cycles,1);
  input.send('\r');assert.equal(await compose,'/mo');
  const approval=tui.question('Exact approval',{kind:'approval'});
  input.send('\x1b[Z');assert.equal(cycles,1);
  input.send('\x1b');await wait(60);assert.equal(await approval,null);
  assert.equal(stopped,undefined);
  input.send('\x1b');await wait(60);assert.equal(stopped,'escape');
});

test('a forced stream redraw restores rows overwritten by SDK stderr',t=>{
  const {tui,output}=fixture(t);
  tui.append('original question',{tone:'user'});
  const before=screen(output);
  output.write('\x1b[23;1HFrom chunk:');
  assert.notDeepEqual(screen(output),before);
  tui.streamEnd({redraw:true});
  assert.deepEqual(screen(output),before);
});

test('stream paints its prefix immediately, batches deltas and flushes the final frame',async t=>{
  const {tui,output}=fixture(t);
  tui.setHeader({modelPending:true,context:'ctx 18%',mode:'Plan'});
  tui.streamStart({prefix:'Draft:\r'});
  assert.equal(screen(output)[1],'◆ Draft:');
  assert.match(screen(output).at(-1),/^● Plan  ·  ctx 18% +[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] \d+\.\ds$/);
  assert.match(screen(output).join('\n'),/^Streaming  ·  Esc stop$/m);
  assert.doesNotMatch(screen(output).join('\n'),/Thinking…/);
  const before=output.writes.length;
  for(const delta of ['\n# Ti','tle\n','~~~diff\n+new\n','-old\n~~~'])tui.streamDelta(delta);
  assert.equal(output.writes.length,before);
  await wait(35);
  assert.equal(output.writes.length,before+1);
  assert.equal(screen(output)[2],'  Title');
  assert.match(output.writes.at(-1),/\x1b\[1;38;5;117m  Title\x1b\[0m/);
  assert.match(output.writes.at(-1),/\x1b\[38;5;78m  │ \+new\x1b\[0m/);
  assert.match(output.writes.at(-1),/\x1b\[38;5;203m  │ -old\x1b\[0m/);
  tui.streamDelta('\nfinal\x1b[2J');
  tui.streamEnd();
  assert.match(screen(output).join('\n'),/final�\[2J/);
  assert.doesNotMatch(screen(output).join('\n'),/Streaming/);

  tui.streamDelta('implicit stream');
  tui.streamEnd();
  assert.match(screen(output).join('\n'),/^◆ implicit stream$/m);
  assert.equal(screen(output).filter(row=>row.startsWith('◆ ')&&!row.startsWith('◆ Darwin')).length,2);
});

test('markdown, standalone diffs and tools use the appropriate light and dark ANSI palettes',t=>{
  const entries=[['assistant','# Heading\n- outside code\n```sh\necho ok\n```'],
    ['notice','## Notice\n### 小标题\n- 事项'],['diff','--- old\n+++ new\n@@ -1 +1 @@\n-old\n+new'],
    ['tool','▶ Started\n✓ Done\n✗ Failed\n+ new tool diff\n- old tool diff']];
  const render=(env)=>{
    const {tui,output}=fixture(t,env);
    for(const [tone,value] of entries)tui.append(value,{tone});
    return output;
  };
  const light=render({COLORFGBG:'0;15'}), dark=render({COLORFGBG:'15;0'}), plain=render({NO_COLOR:'1'});
  function check(output,[accent,heading,activity,added,danger,rule,code]){
    const styled=output.writes.join('');
    for(const [sgr,rows] of [[accent,['◆ Darwin']],[heading,['◆ Heading','  Notice','  小标题','  --- old','  +++ new','  @@ -1 +1 @@']],
      [activity,['  ▶ Started']],[added,['  ✓ Done','  + new tool diff','  +new']],
      [danger,['  ✗ Failed','  - old tool diff','  -old']],[rule,['─'.repeat(87)]],[code,['  │ echo ok']]])
      for(const row of rows)assert.ok(styled.includes(`\x1b[${sgr}m${row}\x1b[0m`),row);
  }
  check(light,['1;38;5;62','1;38;5;25','38;5;31','38;5;28','38;5;160','38;5;250','38;5;24']);
  check(dark,['1;38;5;111','1;38;5;117','38;5;81','38;5;78','38;5;203','38;5;239','38;5;152']);
  assert.doesNotMatch(plain.writes.join(''),/\x1b\[[\d;]*m/);
  assert.match(screen(plain).join('\n'),/^  • outside code\n  │ echo ok\n\n  Notice\n  小标题\n  • 事项$/m);
  assert.doesNotMatch(screen(plain).join('\n'),/```/);
  assert.deepEqual(screen(plain),screen(light));
  assert.deepEqual(screen(plain),screen(dark));
});

test('inline markdown styles only assistant and notice prose and strips markers cleanly in NO_COLOR too',t=>{
  const text='A **bold** and `code` with **unfinished and \x1b[2J';
  const frame=renderDarwinFrame({entries:[{tone:'assistant',text}]});
  assert.ok(frame.lines.includes('◆ A bold and code with **unfinished and \uFFFD[2J'));
  const colored=fixture(t,{COLORFGBG:'15;0'}), plain=fixture(t,{NO_COLOR:'1'});
  for(const {tui} of [colored,plain]){
    tui.append(text+'\n```\n**fenced** `literal`\n```',{tone:'assistant'});
    tui.append('**notice** and `noted`',{tone:'notice'});
    tui.append('**tool** and `untouched`',{tone:'tool'});
  }
  const writes=colored.output.writes.join('');
  assert.match(writes,/A \x1b\[1mbold\x1b\[0m and \x1b\[38;5;152mcode\x1b\[0m with \*\*unfinished and \uFFFD\[2J/);
  assert.match(writes,/\x1b\[1mnotice\x1b\[0m and \x1b\[38;5;152mnoted\x1b\[0m/);
  assert.match(writes,/\x1b\[38;5;152m  │ \*\*fenced\*\* `literal`\x1b\[0m/);
  assert.match(screen(colored.output).join('\n'),/\*\*tool\*\* and `untouched`/);
  assert.doesNotMatch(plain.output.writes.join(''),/\x1b\[[\d;]*m/);
  assert.ok(screen(plain.output).includes('◆ A bold and code with **unfinished and \uFFFD[2J'));
});

test('tool upserts animate in place, preserve order and clear the spinner when idle or closed',t=>{
  t.mock.timers.enable({apis:['setInterval','Date'],now:1000});
  const started=t.mock.method(globalThis,'setInterval'), stopped=t.mock.method(globalThis,'clearInterval');
  const {input,output,tui}=fixture(t,{COLORFGBG:'15;0'});
  tui.upsertTool('read',{label:'Read repo',details:['old detail']});
  assert.match(output.writes.at(-1),/\x1b\[38;5;81m  ⠋ Read repo  0\.0s\x1b\[0m/);
  assert.equal(started.mock.calls[0].arguments[1],80);
  tui.append('Between tools',{tone:'notice'});
  t.mock.timers.tick(160);
  assert.match(screen(output).join('\n'),/⠹ Read repo  0\.2s/);
  tui.upsertTool('read',{status:'done',label:'Read repo',summary:'2 files',details:['new detail']});
  assert.match(output.writes.at(-1),/\x1b\[38;5;78m  ✓ Read repo  2 files  \(0\.2s\)\x1b\[0m/);
  assert.equal(stopped.mock.calls.at(-1).arguments[0],started.mock.calls[0].result);
  const done=screen(output);
  assert.equal(done.filter(row=>row.includes('Read repo')).length,1);
  assert.equal(done[1],'  ✓ Read repo  2 files  (0.2s)');
  assert.equal(done[3],'  Between tools');
  input.send('\x0f');
  assert.match(screen(output).join('\n'),/new detail/);
  assert.doesNotMatch(screen(output).join('\n'),/old detail/);
  const idleWrites=output.writes.length;
  t.mock.timers.tick(240);
  assert.equal(output.writes.length,idleWrites);

  tui.upsertTool('read',{status:'error',label:'Read repo',summary:'denied'});
  assert.match(output.writes.at(-1),/\x1b\[38;5;203m  ✗ Read repo  denied  \(0\.2s\)\x1b\[0m/);
  tui.setHeader({thinking:true,modelPending:true});
  assert.match(screen(output).join('\n'),/^Thinking…  ·  Esc stop$/m);
  assert.match(screen(output).at(-1),/⠋ 0\.0s$/);
  tui.setHeader({thinking:false});
  const pendingWrites=output.writes.length;
  t.mock.timers.tick(80);
  assert.equal(output.writes.length,pendingWrites+1);
  assert.match(screen(output).at(-1),/⠙ 0\.1s$/);
  tui.setHeader({modelPending:false});
  assert.equal(stopped.mock.calls.at(-1).arguments[0],started.mock.calls[1].result);
  tui.upsertTool('another',{label:'Next tool'});
  tui.close();
  assert.equal(stopped.mock.calls.at(-1).arguments[0],started.mock.calls[2].result);
  started.mock.restore();stopped.mock.restore();
});

test('activity renders under the composer with elapsed status and stays isolated by view',t=>{
  const startedAt=new Date(2026,2,9,8,5,6).getTime();
  t.mock.timers.enable({apis:['setInterval','Date'],now:startedAt});
  const {output,tui}=fixture(t,{COLORFGBG:'15;0'});
  output.columns=140;
  tui.question('');
  const command='git status --short -- '+ 'a'.repeat(62) + '/project';
  const running={status:'running',label:'bash',command,ts:startedAt,startedAt};
  tui.setActivity(running);
  let [draft,upper,bar,lower]=screen(output).slice(-5);
  assert.match(draft,/^❯ /);
  assert.equal(upper,'─'.repeat(139));
  assert.equal(lower,upper);
  assert.ok(bar.startsWith(`  ● [08:05:06] ${command}`));
  assert.ok(bar.endsWith('running 0.0s'));
  assert.equal(bar.length,139);
  assert.match(output.writes.at(-1),/\x1b\[38;5;214m●/);
  t.mock.timers.tick(1120);
  assert.ok(screen(output).at(-3).endsWith('running 1.1s'));
  assert.doesNotMatch(renderDarwinFrame({rows:8,activity:running}).lines.join('\n'),/git status/);

  tui.upsertTool('bash',{status:'done',label:'bash',summary:'git status',preview:'worktree clean'});
  assert.match(screen(output).join('\n'),/● Ran 1 command \(git status\)  \(Ctrl\+O to expand\)/);
  tui.upsertTool('bash',{status:'done',label:'bash',summary:'git status',preview:'updated preview'});
  tui.toggleDetails();
  assert.match(screen(output).join('\n'),/✓ bash  git status[^\n]*\n    └ updated preview/);
  tui.toggleDetails();
  tui.setActivity({...running,status:'done',finishedAt:Date.now(),preview:'worktree clean'});
  bar=screen(output).at(-3);
  assert.ok(bar.startsWith(`  ✓ [08:05:06] ${command}  →  worktree clean`));
  assert.ok(bar.endsWith('1.1s'));
  assert.match(output.writes.at(-1),/\x1b\[38;5;78m✓/);

  tui.setActivity({status:'error',label:'read',command:'worker.txt',preview:'missing',startedAt,finishedAt:Date.now()},{view:'sub-1'});
  assert.equal(screen(output).at(-3),bar);
  tui.setActiveView('sub-1');
  assert.match(screen(output).at(-3),/^  ✗ \[08:05:06\] read worker\.txt  →  missing +failed 1\.1s$/);
  assert.match(output.writes.at(-1),/\x1b\[38;5;203m✗/);
  tui.clear({view:'sub-1'});
  assert.doesNotMatch(screen(output).join('\n'),/worker\.txt|git status/);
  tui.setActiveView('main');
  assert.equal(screen(output).at(-3),bar);
  tui.setActivity(null);
  assert.doesNotMatch(screen(output).join('\n'),/\[08:05:06\]/);
});

test('command views share agent navigation and show only one footer row for the same run',async t=>{
  const {input,output,tui}=fixture(t);
  const view='cmd:example', command='printf demo', startedAt=Date.now();
  const label=`[${new Date(startedAt).toTimeString().slice(0,8)}] ${command}`;
  const main={id:'main',label:'main'};
  const run={id:view,kind:'command',label,status:'running',meta:'running',startedAt};
  const activity={viewId:view,status:'running',label:'bash',command,startedAt};
  const selected=[];
  tui.question('');
  tui.onSelectAgent(id=>{selected.push(id);tui.setActiveView(id);});
  tui.append('Main transcript');
  tui.append(`$ ${command}`,{tone:'user',view});
  tui.streamStart({tone:'plain',view});
  tui.streamDelta('Live output',{view});
  tui.setActivity(activity);
  tui.setHeader({agents:[main,run]});
  assert.equal(screen(output).filter(row=>row.includes(label)).length,1);
  assert.match(screen(output).at(-1),/printf demo  running$/);

  input.send('\x07\x1b[B\r');
  assert.deepEqual(selected,[view]);
  assert.equal(screen(output)[0],`◆ Darwin · Cmd: ${label} · Esc to switch`);
  assert.match(screen(output).join('\n'),/\$ printf demo[\s\S]*Live output/);
  assert.doesNotMatch(screen(output).join('\n'),/Main transcript/);
  input.send('\x1b');await wait(60);
  input.send('\x1b[A\r');
  assert.deepEqual(selected,[view,'main']);
  assert.match(screen(output).join('\n'),/Main transcript/);

  const done={...run,status:'done',meta:'Live output',finishedAt:Date.now()};
  tui.setHeader({agents:[main,done]});
  tui.setActivity({...activity,status:'done',preview:'Live output',finishedAt:done.finishedAt});
  assert.match(screen(output).at(-3),/✓ .*printf demo  →  Live output/);
  const others=Array.from({length:5},(_,i)=>({id:`sub-${i}`,label:`Worker ${i}`,status:'done'}));
  const frame=renderDarwinFrame({header:{agents:[main,...others,run]},activity});
  assert.equal(frame.lines.filter(row=>row.includes(label)).length,1);
  assert.match(frame.lines.find(row=>row.includes(label)),/● .*running/);
});

test('finished bash commands including errors collapse from main footer but remain inspectable via Ctrl+G',async t=>{
  const {input,output,tui}=fixture(t);
  const selected=[];
  tui.onSelectAgent(id=>{selected.push(id);tui.setActiveView(id);});
  tui.append('Main chat');
  tui.append('$ tailscale ssh',{tone:'user',view:'cmd:1'});
  tui.append('Command exited with code 2',{tone:'plain',view:'cmd:1'});
  tui.append('Room board',{view:'room:r1'});
  const main={id:'main',label:'主会话',status:'idle'};
  const failedCmd={id:'cmd:1',kind:'command',label:'[20:40:02] tailscale ssh',status:'error',meta:'Command exited with code 2'};
  const doneCmd={id:'cmd:2',kind:'command',label:'[20:40:02] for scheme',status:'done',meta:'timed out'};
  const runningCmd={id:'cmd:3',kind:'command',label:'[20:43:05] sleep 10',status:'running',meta:'运行中'};
  const room={id:'room:r1',kind:'room',label:'[小黑屋] 排查',status:'idle',meta:'进行中 · 1 成员'};

  tui.setHeader({mode:'全自动',agents:[main,failedCmd,doneCmd],activeAgentId:'main'});
  const prompt=tui.question('');
  // Finished commands (even with non-zero exit / error status) must not clutter under 主会话.
  let text=screen(output).join('\n');
  assert.doesNotMatch(text,/主会话|tailscale ssh|for scheme|Ctrl\+G 子代理/);

  // Ctrl+G still opens the full switcher so recent finished commands can be inspected on demand.
  input.send('\x07');
  text=screen(output).join('\n');
  assert.match(text,/❯ ● 主会话[\s\S]*✗ \[20:40:02\] tailscale ssh[\s\S]*✓ \[20:40:02\] for scheme/);
  input.send('\x1b[B\r');
  assert.deepEqual(selected,['cmd:1']);
  assert.match(screen(output).join('\n'),/Darwin · Cmd: \[20:40:02\] tailscale ssh[\s\S]*Command exited with code 2/);

  // Returning to main collapses finished commands again.
  input.send('\x1b');await wait(60);
  input.send('\x1b[A\r');
  assert.deepEqual(selected,['cmd:1','main']);
  assert.doesNotMatch(screen(output).join('\n'),/主会话|tailscale ssh|for scheme/);

  // When a room or running command is active, finished commands stay hidden in passive main footer,
  // and pressing Down from main focuses the active view rather than a hidden finished command.
  tui.setHeader({agents:[main,failedCmd,doneCmd,room]});
  text=screen(output).join('\n');
  assert.match(text,/● 主会话[\s\S]*\[小黑屋\] 排查/);
  assert.doesNotMatch(text,/tailscale ssh|for scheme/);
  input.send('\x1b[B');
  assert.match(screen(output).join('\n'),/❯ ● \[小黑屋\] 排查/);
  input.send('\x1b');await wait(60);

  tui.setHeader({agents:[main,runningCmd,failedCmd,doneCmd]});
  text=screen(output).join('\n');
  assert.match(text,/● 主会话[\s\S]*sleep 10/);
  assert.doesNotMatch(text,/tailscale ssh|for scheme/);

  tui.close();
  assert.equal(await prompt,null);
});

test('Up and Down keep at most 100 distinct adjacent submissions and restore the draft and caret',async t=>{
  const {tui,input,output}=fixture(t);
  for(let i=0;i<103;i++){
    const pending=tui.question('',{echo:false});
    const value='sent-'+Math.min(i,101);
    input.send(value+'\r');
    assert.equal(await pending,value);
  }
  const pending=tui.question('');
  const composer=()=>screen(output).at(-3);
  input.send('abc\x1b[D\x1b[A');
  assert.equal(composer(),'❯ sent-101');
  input.send('\x1b[A');
  assert.equal(composer(),'❯ sent-100');
  input.send('\x1b[A'.repeat(100));
  assert.equal(composer(),'❯ sent-2');
  input.send('\x1b[B'.repeat(100)+'!\r');
  assert.equal(await pending,'ab!c');
});

test('Up and Down recall only the active view’s own submissions',async t=>{
  const {tui,input,output}=fixture(t);
  const composer=()=>screen(output).at(-3);
  for(const [view,text] of [['main','Main first'],['main','Main second'],['sub-1','Worker first'],['sub-2','Other worker']]){
    tui.setActiveView(view);
    const pending=tui.question('',{echo:false});
    if(view!=='main'){
      input.send('\x1b[A');
      assert.equal(composer(),'❯ Type a task or / for commands…');
    }
    input.send(text+'\r');
    assert.equal(await pending,text);
  }
  tui.setActiveView('main');
  const pending=tui.question('',{echo:false});
  input.send('\x1b[A\x1b[A');
  assert.equal(composer(),'❯ Main first');
  tui.setActiveView('sub-1');
  input.send('\x15\x1b[A');
  assert.equal(composer(),'❯ Worker first');
  input.send('\x1b[A');
  assert.equal(composer(),'❯ Worker first');
  input.send('\x1b[B');
  assert.equal(composer(),'❯ Type a task or / for commands…');
  tui.setActiveView('sub-2');
  input.send('\x1b[A\r');
  assert.equal(await pending,'Other worker');
});

test('multiline arrows and Ctrl+W/U/K edit the draft at the caret',async t=>{
  const {tui,input}=fixture(t);
  const past=tui.question('');
  input.send('old entry\r');
  await past;
  const pending=tui.question('');
  input.send('你 bcde\nX yz\nfoo bar  ');
  input.send('\x17'); // Delete the word and its trailing spaces.
  input.send('\x1b[A\x1b[A\x1b[A\x15'); // Stay in the draft at the top.
  input.send('ok\x1b[B\x0b'); // Kill to end of the middle line.
  input.send('\r');
  assert.equal(await pending,'okde\nX \nfoo ');
});

test('split SGR wheel events scroll exactly three lines without moving the composer',async t=>{
  const {tui,input,output}=fixture(t);
  const pending=tui.question('');
  tui.setHeader({context:'ctx 18%'});
  tui.streamStart({tone:'notice',prefix:Array.from({length:35},(_,i)=>'row '+i).join('\n')});
  input.send('draft');
  const latest=screen(output);
  assert.equal(latest[1],'  row 17');
  input.send('\x1b[<64;4');input.send(';5M');
  const scrolled=screen(output);
  assert.equal(scrolled[1],'  row 14');
  assert.equal(scrolled.at(-3),'❯ draft');
  input.send('\x1b[<65;4;5M');
  assert.deepEqual(screen(output).slice(0,-1),latest.slice(0,-1));
  input.send('\x1b[<64;4;5M');
  tui.streamDelta('\nrow 35\nrow 36');
  tui.streamEnd();
  const ended=screen(output);
  assert.equal(ended[2],scrolled[1]); // The cleared streaming hint frees one more history row.
  tui.append('next event',{tone:'tool'});
  assert.equal(screen(output)[1],ended[1]);
  input.send('\r');
  assert.equal(await pending,'draft');
});

test('busy composer completes commands and files, and Escape only closes the menu',async t=>{
  const commands=['/plan',{name:'/tea',takesArg:true}];
  const {tui,input,output}=fixture(t,{},commands,()=>['src/one.mjs','src/two.mjs']);
  const steered=[],interrupted=[];
  tui.onSteer(text=>steered.push(text));
  tui.onInterrupt(reason=>interrupted.push(reason));
  tui.setHeader({state:'Running'});

  input.send('/pl');
  assert.match(screen(output).join('\n'),/^❯ \/plan +Toggle Plan mode/m);
  input.send('\x1b');await wait(60);
  assert.doesNotMatch(screen(output).join('\n'),/Tab complete/);
  assert.equal(screen(output).at(-3),'❯ /pl');
  assert.deepEqual(interrupted,[]);
  input.send('\x15/pl\r');
  assert.deepEqual(steered,['/plan']);

  input.send('/te\r');
  assert.equal(screen(output).at(-3),'❯ /tea ');
  assert.deepEqual(steered,['/plan']);
  input.send('主题\r');
  assert.deepEqual(steered,['/plan','/tea 主题']);

  input.send('@src/\x1b[B\t');
  assert.equal(screen(output).at(-3),'❯ @src/two.mjs ');
  assert.deepEqual(steered,['/plan','/tea 主题']);
});

test('busy composer shows queued messages and requests immediate steering on empty Enter',t=>{
  const {tui,input,output}=fixture(t);
  const steered=[];
  tui.onSteer(text=>steered.push(text),{echo:false});
  tui.setHeader({state:'Running',queued:[]});
  input.send('\r');
  assert.deepEqual(steered,[]);
  input.send('不自动回显\r');
  assert.deepEqual(steered,['不自动回显']);
  assert.doesNotMatch(screen(output).join('\n'),/不自动回显/);

  tui.setHeader({queued:['第一条']});
  assert.equal(screen(output).at(-5),'  ▸ 第一条  (Enter to steer now)');
  tui.setHeader({queued:['第一条','第二条']});
  assert.equal(screen(output).at(-5),'  ▸ 第二条  (2 queued · Enter to steer now)');
  input.send('\r');
  assert.deepEqual(steered,['不自动回显','']);

  output.rows=6;output.emit('resize');
  assert.equal(screen(output).at(-5),'  ▸ 第二条  (2 queued · Enter to steer now)');
  assert.equal(screen(output).at(-3),'❯ ');
  tui.setHeader({queued:[]});
  assert.doesNotMatch(screen(output).join('\n'),/Enter to steer now/);
  input.send('\r');
  assert.deepEqual(steered,['不自动回显','']);
});

test('busy composer accepts editing and paste, sends steering and clears draft before interrupting',async t=>{
  const {tui,input,output}=fixture(t);
  const steered=[],interrupted=[];
  const off=tui.onSteer(text=>steered.push(text));
  tui.onInterrupt(reason=>interrupted.push(reason));
  tui.setHeader({state:'Running'});
  input.send('first  trash\x17\x1b[200~line\r\nsecond\x1b[201~\r');
  assert.deepEqual(steered,[]);
  assert.match(screen(output).join('\n'),/❯ first  line\n  second/);
  input.send('\r');
  assert.deepEqual(steered,['first  line\nsecond']);
  assert.equal(screen(output).filter(row=>row.startsWith('❯ first  line')).length,1);
  assert.equal(screen(output).at(-3),'❯ ');

  input.send('clear me\x1b');await wait(60);
  assert.deepEqual(interrupted,[]);
  input.send('\x03');
  assert.deepEqual(interrupted,[]);
  assert.doesNotMatch(screen(output).join('\n'),/clear me/);
  input.send('\x1b');await wait(60);
  assert.deepEqual(interrupted,['escape']);

  off();
  input.send('next turn\r');
  const approval=tui.question('Exact approval',{kind:'approval'});
  assert.doesNotMatch(screen(output).join('\n'),/next turn/);
  input.send('yes\r');
  assert.equal(await approval,'yes');
  const next=tui.question('');
  assert.match(screen(output).at(-3),/❯ next turn/);
  input.send('\r');
  assert.equal(await next,'next turn');
  assert.equal(steered.length,1);
});

test('narrow footer fits mode and context next to the truncated model during streaming',()=>{
  for(const mode of ['Plan','Auto-edit','Full-auto']){
    const header={mode,context:'ctx 18%',streaming:true,model:'fixture/model',cwd:'/demo'};
    if(mode==='Plan')header.permissions='Plan · Explore without edits';
    const frame=renderDarwinFrame({columns:32,rows:8,header,kind:'busy',draft:'编辑中'});
    assert.ok(frame.lines.at(-1).startsWith('● '+mode+'  ·  f…'));
    assert.ok(frame.lines.at(-1).endsWith('  ·  ctx 18%'));
    assert.equal(frame.lines[frame.row-3],'Streaming  ·  Ctrl+C clear');
    assert.equal(frame.lines.at(-2),'─'.repeat(31));
    assert.equal(frame.lines[frame.row-1],'❯ 编辑中');
  }
});

test('footer colors the mode separately from context and shortcuts',t=>{
  const {tui,output}=fixture(t,{COLORFGBG:'15;0'});
  tui.setHeader({canCyclePermission:true,model:'fixture/local',context:'ctx 18%'});
  for(const [mode,color] of [['Plan',81],['Auto-edit',78],['Full-auto',203],['Bypass permissions',203]]){
    tui.setHeader({mode});
    const footer=screen(output).at(-1);
    assert.ok(footer.startsWith(`● ${mode}  ·  fixture/local  ·  ctx 18%  `));
    assert.ok(footer.endsWith('Shift+Tab mode  ·  Ctrl+O details'));
    assert.equal(footer.length,output.columns-1);
    assert.ok(output.writes.at(-1).includes(`\x1b[38;5;${color}m● ${mode}\x1b[0m`));
  }
  tui.append('用户',{tone:'user'});
  assert.match(output.writes.at(-1),/\x1b\[48;5;237;38;5;255m❯ 用户/);
});

test('agent footer shows statuses and supports navigation without interrupting the task',async t=>{
  t.mock.timers.enable({apis:['setInterval','Date'],now:1000});
  const {input,output,tui}=fixture(t);
  const selected=[],interrupted=[];
  tui.onSelectAgent(id=>{selected.push(id);tui.setActiveView(id);});
  tui.onInterrupt(reason=>interrupted.push(reason));
  tui.append('Main transcript');
  tui.append('Alpha transcript',{view:'sub-1'});
  tui.append('Beta transcript',{view:'sub-2'});
  tui.setHeader({state:'Running',agents:[
    {id:'main',label:'main'},
    {id:'sub-1',label:'Demo A',status:'running',startedAt:1000,meta:'只读'},
    {id:'sub-2',label:'Demo B',status:'done',startedAt:0,finishedAt:3200},
  ]});
  assert.match(screen(output).at(-4),/Ctrl\+G agents$/);
  assert.deepEqual(screen(output).slice(-3),['  ● main','  ⠋ Demo A  只读','  ✓ Demo B  3.2s']);
  t.mock.timers.tick(80);
  assert.equal(screen(output).at(-2),'  ⠙ Demo A  只读');

  // Wheel-translated arrow bursts must never enter subagent navigation or switch views.
  input.send('\x1b[B\x1b[B\x1b[B');
  assert.equal(screen(output).at(-3),'  ● main');
  assert.match(screen(output).join('\n'),/Main transcript/);
  assert.doesNotMatch(screen(output).join('\n'),/Alpha transcript|Beta transcript/);
  assert.deepEqual(selected,[]);

  input.send('\x07');
  assert.equal(screen(output).at(-3),'❯ ● main');
  input.send('\x1b[B');
  assert.match(output.writes.at(-1),/\x1b\[1;38;5;111m❯ \x1b\[0m\x1b\[38;5;81m⠙\x1b\[0m.*\x1b\[38;5;245m  只读/);
  assert.match(screen(output).join('\n'),/Darwin · Agent: Demo A[\s\S]*Alpha transcript/);
  assert.doesNotMatch(screen(output).join('\n'),/Main transcript|Beta transcript/);
  assert.deepEqual(selected,[]);
  input.send('\r');
  assert.deepEqual(selected,['sub-1']);
  assert.equal(screen(output)[0],'◆ Darwin · Agent: Demo A · Esc to switch');

  input.send('\x1b[B');
  assert.equal(screen(output).at(-2),'  ⠙ Demo A  只读');
  assert.match(screen(output).at(-4),/Esc agents$/);

  input.send('\x1b');await wait(60);
  assert.deepEqual(interrupted,[]);
  assert.deepEqual(selected,['sub-1']);
  assert.equal(screen(output).at(-2),'❯ ⠙ Demo A  只读');
  assert.match(screen(output).join('\n'),/Darwin · Agent: Demo A[\s\S]*Alpha transcript/);
  input.send('\x1b[A');
  assert.match(screen(output).join('\n'),/Main transcript/);
  assert.doesNotMatch(screen(output).join('\n'),/Alpha transcript/);
  input.send('\x1b');await wait(60);
  assert.match(screen(output).join('\n'),/Darwin · Agent: Demo A[\s\S]*Alpha transcript/);
  assert.equal(screen(output).at(-2),'  ⠙ Demo A  只读');

  input.send('\x1b');await wait(60);
  input.send('\x1b[B');
  assert.match(screen(output).join('\n'),/Darwin · Agent: Demo B[\s\S]*Beta transcript/);
  assert.equal(screen(output).at(-1),'❯ ● Demo B  3.2s');
  assert.deepEqual(selected,['sub-1']);
  input.send('\r');
  assert.deepEqual(selected,['sub-1','sub-2']);
  assert.equal(screen(output)[0],'◆ Darwin · Agent: Demo B · Esc to switch');

  tui.setActiveView('main');
  input.send('\x07\x1b[A');
  assert.equal(screen(output).at(-3),'  ● main');
  input.send('\x07继续');
  assert.equal(screen(output).at(-3),'  ● main');
  assert.ok(screen(output).includes('❯ 继续'));

  tui.setHeader({agents:[
    {id:'main',label:'main'},
    {id:'sub-1',label:'Demo A',status:'done',startedAt:1000,finishedAt:4000,meta:'只读'},
    {id:'sub-2',label:'Demo B',status:'done',startedAt:0,finishedAt:3200},
  ]});
  assert.doesNotMatch(screen(output).join('\n'),/Demo A|Demo B|Ctrl\+G 子代理/);

  tui.setActiveView('sub-1');
  assert.deepEqual(screen(output).slice(-3),['  ○ main','  ● Demo A  只读','  ✓ Demo B  3.2s']);
  tui.setActiveView('main');
  assert.doesNotMatch(screen(output).join('\n'),/Demo A|Demo B|Ctrl\+G 子代理/);
  input.send('\x03\x07');
  assert.equal(screen(output).at(-3),'❯ ● main');
  input.send('\x1b');await wait(60);
  assert.doesNotMatch(screen(output).join('\n'),/Demo A|Demo B|Ctrl\+G 子代理/);
});

test('interleaved streams and tools keep separate transcripts across view switches',t=>{
  t.mock.timers.enable({apis:['setInterval','Date'],now:1000});
  const {output,tui}=fixture(t);
  tui.streamStart({prefix:'Primary\r'});
  tui.streamStart({view:'sub-1',prefix:'Worker\r'});
  tui.streamDelta('\nprimary delta');
  tui.streamDelta('\nworker delta',{view:'sub-1'});
  tui.setActiveView('sub-1');
  assert.match(screen(output).join('\n'),/^◆ Worker\n  worker delta$/m);
  assert.doesNotMatch(screen(output).join('\n'),/Primary|primary delta/);

  tui.upsertTool('scan',{label:'Primary scan',status:'done'});
  tui.upsertTool('scan',{view:'sub-1',label:'Worker scan'});
  tui.streamDelta(' final',{view:'sub-1'});
  tui.streamEnd({view:'sub-1'});
  assert.match(screen(output).join('\n'),/worker delta final.*\n.*\n  ⠋ Worker scan/);
  assert.doesNotMatch(screen(output).join('\n'),/Primary scan/);

  tui.setActiveView('main');
  tui.streamDelta(' final');
  tui.streamEnd();
  assert.match(screen(output).join('\n'),/^◆ Primary\n  primary delta final\n\n  ✓ Primary scan/m);
  assert.doesNotMatch(screen(output).join('\n'),/Worker|worker delta/);
  t.mock.timers.tick(80);
  tui.setActiveView('sub-1');
  assert.match(screen(output).join('\n'),/  ⠙ Worker scan/);

  tui.clear({view:'sub-1'});
  tui.setActiveView('sub-1');
  assert.doesNotMatch(screen(output).join('\n'),/Worker|Primary/);
  tui.removeView('sub-1');
  assert.match(screen(output).join('\n'),/primary delta final/);
});

test('primary screen pushes overflow transcript cleanly into native scrollback without duplicating on composer edits',async t=>{
  const {input,output,tui}=fixture(t);
  output.columns=64;output.rows=12;output.emit('resize');
  const answer=tui.question('prompt',{kind:'compose'});
  for(let i=1;i<=25;i++)tui.append(`message line ${i}`,{tone:'assistant'});
  const beforeEdit=terminal(output);
  assert.ok(beforeEdit.scrollback.some(row=>row.includes('message line 1')),'early lines should flow into native scrollback');
  assert.ok(beforeEdit.rows.some(row=>row.includes('message line 25')),'latest line should stay in viewport');
  assert.equal(beforeEdit.all.filter(row=>row.includes('message line 10')).length,1);
  const scrollbackBefore=beforeEdit.scrollback.slice();
  input.send('typing in composer');
  const afterEdit=terminal(output);
  assert.deepEqual(afterEdit.scrollback,scrollbackBefore,'typing should not pollute or duplicate scrollback');
  assert.match(screen(output).at(-3),/❯ typing in composer/);
  input.send('\r');
  assert.equal(await answer,'typing in composer');
});

test('room views stay visible on error or attention, show room chrome, and style error notices in red',async t=>{
  const {output,tui}=fixture(t);
  tui.setHeader({mode:'Auto-edit',agents:[
    {id:'main',label:'main',status:'idle'},
    {id:'room:r1',kind:'room',label:'[小黑屋] 协作测试',meta:'✗ 成员启动失败',status:'error',attention:true},
  ],activeAgentId:'main'});
  const mainView=screen(output);
  assert.match(mainView.at(-1),/✗ \[小黑屋\] 协作测试  ✗ 成员启动失败/);
  tui.append('成员 coordinator 启动失败',{tone:'error',view:'room:r1'});
  tui.setActiveView('room:r1');
  const roomView=screen(output);
  assert.equal(roomView[0],'◆ Darwin · Room: [小黑屋] 协作测试 · Esc to switch');
  assert.match(roomView.join('\n'),/成员 coordinator 启动失败/);
  assert.match(output.writes.at(-1),/\x1b\[38;5;203m  成员 coordinator 启动失败\x1b\[0m/);
  const waitMsg=tui.question('room',{kind:'compose'});
  assert.match(screen(output).at(-5),/Message room/);
  tui.close();
  assert.equal(await waitMsg,null);
});

test('idle mounted room stays visible on main and can be re-entered with a single Down arrow plus Enter',async t=>{
  const {input,output,tui}=fixture(t);
  const selected=[];
  tui.onSelectAgent(id=>{selected.push(id);tui.setActiveView(id);});
  tui.append('Main chat');
  tui.append('Room board',{view:'room:r1'});
  tui.setHeader({mode:'Auto-edit',agents:[
    {id:'main',label:'main',status:'idle'},
    {id:'room:r1',kind:'room',label:'[小黑屋] 查询 youfi',meta:'进行中 · 1 成员',status:'idle'},
  ],activeAgentId:'main'});
  const mainFrame=screen(output);
  assert.match(mainFrame.at(-3),/↓\/Ctrl\+G room$/);
  assert.match(mainFrame.at(-1),/○ \[小黑屋\] 查询 youfi  进行中 · 1 成员/);
  const waitPrompt=tui.question('main',{kind:'compose'});
  // Wheel-translated burst stays ignored, while a single Down tap focuses the room directly below main.
  input.send('\x1b[B\x1b[B\x1b[B');
  assert.deepEqual(selected,[]);
  input.send('\x1b[B');
  assert.match(screen(output).at(-1),/^❯ ● \[小黑屋\] 查询 youfi/);
  assert.match(screen(output).join('\n'),/Room board/);
  input.send('\r');
  assert.deepEqual(selected,['room:r1']);
  assert.equal(screen(output)[0],'◆ Darwin · Room: [小黑屋] 查询 youfi · Esc to switch');
  tui.close();
  assert.equal(await waitPrompt,null);
});

test('agent nav clamps cleanly at bottom and top without jumping back across subagent and room',async t=>{
  const {input,output,tui}=fixture(t);
  const selected=[];
  tui.onSelectAgent(id=>{selected.push(id);tui.setActiveView(id);});
  tui.append('Main chat');
  tui.append('Subagent log',{view:'sub-1'});
  tui.append('Room board',{view:'room:r1'});
  tui.setHeader({mode:'Auto-edit',agents:[
    {id:'main',label:'main',status:'idle'},
    {id:'sub-1',label:'Scout',status:'done'},
    {id:'room:r1',kind:'room',label:'[小黑屋] 核验',meta:'进行中 · 1 成员',status:'idle'},
  ],activeAgentId:'main'});
  const waitPrompt=tui.question('main',{kind:'compose'});

  // From main, Down moves to sub-1, then room:r1, and hard-stops at the bottom item.
  input.send('\x1b[B');
  assert.match(screen(output).at(-2),/^❯ ● Scout/);
  input.send('\x1b[B');
  assert.match(screen(output).at(-1),/^❯ ● \[小黑屋\] 核验/);
  const writesAtBottom=output.writes.length;
  input.send('\x1b[B');
  input.send('\x1b[B');
  assert.equal(output.writes.length,writesAtBottom,'Down at bottom must not wrap or redraw');
  assert.match(screen(output).at(-1),/^❯ ● \[小黑屋\] 核验/);

  // Inserting a new subagent ahead of room keeps focus pinned on room:r1.
  tui.setHeader({agents:[
    {id:'main',label:'main',status:'idle'},
    {id:'sub-0',label:'New Scout',status:'running'},
    {id:'sub-1',label:'Scout',status:'done'},
    {id:'room:r1',kind:'room',label:'[小黑屋] 核验',meta:'进行中 · 1 成员',status:'idle'},
  ]});
  assert.match(screen(output).at(-1),/^❯ ● \[小黑屋\] 核验/);

  // Enter room, press Esc to navigate up: Up at main (top) must clamp at main instead of bouncing back to room.
  input.send('\r');
  assert.deepEqual(selected,['room:r1']);
  input.send('\x1b');await wait(60);
  assert.match(screen(output).at(-1),/^❯ ● \[小黑屋\] 核验/);
  input.send('\x1b[B');
  assert.match(screen(output).at(-1),/^❯ ● \[小黑屋\] 核验/);
  input.send('\x1b[A');
  assert.match(screen(output).at(-2),/^❯ ● Scout/);
  input.send('\x1b[A');
  assert.match(screen(output).at(-3),/^❯ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] New Scout/);
  input.send('\x1b[A');
  assert.match(screen(output).at(-4),/^❯ ● main/);
  input.send('\x1b[A');
  assert.match(screen(output).at(-4),/^❯ ● main/,'Up at top from a non-main view must stay on main');
  assert.match(screen(output).join('\n'),/Main chat/);

  tui.close();
  assert.equal(await waitPrompt,null);
});

test('renders Markdown headings, links, tables, blockquotes, lists and rules cleanly without raw syntax',t=>{
  const {output,tui}=fixture(t,{COLORFGBG:'15;0'});
  tui.append([
    '## 排查结论',
    '',
    '见 [src/darwin-runtime.mjs:1050](/Users/demo/project/darwin/src/darwin-runtime.mjs:1050) 的调用链。',
    '',
    '> 仅允许访问当前会话关联的小黑屋。',
    '',
    '- 一级项：**重点 `code`**',
    '  - 二级嵌套项',
    '',
    '1. 第一步',
    '',
    '| 场景 | 结果 |',
    '| --- | --- |',
    '| 默认关联 | 已支持 |',
    '| 跨会话隔离 | 已修复 |',
    '',
    '---',
  ].join('\n'),{tone:'assistant'});
  const rendered=screen(output).join('\n');
  assert.match(rendered,/◆ 排查结论/);
  assert.doesNotMatch(rendered,/## 排查结论/);
  assert.match(rendered,/src\/darwin-runtime\.mjs:1050/);
  assert.doesNotMatch(rendered,/\/Users\/demo\/project\/darwin\/src\/darwin-runtime\.mjs:1050/);
  assert.match(rendered,/│ 仅允许访问当前会话关联的小黑屋。/);
  assert.match(rendered,/• 一级项：重点 code/);
  assert.match(rendered,/◦ 二级嵌套项/);
  assert.match(rendered,/1\. 第一步/);
  assert.match(rendered,/┌─+┬─+┐/);
  assert.match(rendered,/│ 场景 +│ 结果 +│/);
  assert.match(rendered,/├─+┼─+┤/);
  assert.match(rendered,/│ 默认关联 +│ 已支持 +│/);
  assert.match(rendered,/│ 跨会话隔离 +│ 已修复 +│/);
  assert.match(rendered,/└─+┴─+┘/);
  assert.doesNotMatch(rendered,/\| --- \|/);
  const ansi=output.writes.join('');
  assert.match(ansi,/\x1b\[4;38;5;117msrc\/darwin-runtime\.mjs:1050\x1b\[0m/);
});

test('folds bash and explore tool bursts, thinking, and attachments by default and expands them on Ctrl+O',t=>{
  const {input,output,tui}=fixture(t,{COLORFGBG:'15;0'});
  output.columns=130;output.rows=32;output.emit('resize');
  tui.append('排查 3300 端口',{tone:'user'});
  tui.appendAttachments([
    {name:'shot1.png',mimeType:'image/png',bytes:24_576},
    {name:'shot2.jpg',mimeType:'image/jpeg',bytes:145_408},
  ]);
  tui.upsertTool('r1',{status:'done',label:'read',summary:'src/darwin-tui.mjs',details:['read src/darwin-tui.mjs']});
  tui.upsertTool('r2',{status:'done',label:'read',summary:'docs/SKILL.md',details:['read docs/SKILL.md']});
  tui.upsertTool('b1',{status:'done',label:'bash',summary:'tailscale ping -c 3 100.90.43.8',preview:'pong',details:['$ tailscale ping -c 3 100.90.43.8','pong']});
  tui.upsertTool('b2',{status:'error',label:'bash',summary:'ssh -o BatchMode=yes mark-45 true',preview:'Command exited with code 255',details:['$ ssh -o BatchMode=yes mark-45 true','Command exited with code 255']});
  tui.upsertTool('r3',{status:'done',label:'read',summary:'src/darwin-runtime.mjs',details:['read src/darwin-runtime.mjs']});
  tui.upsertTool('b3',{status:'done',label:'bash',summary:'git show bdfa832',preview:'ok',details:['$ git show bdfa832']});
  tui.upsertTool('b4',{status:'done',label:'bash',summary:'git show f6fc38e',preview:'ok',details:['$ git show f6fc38e']});
  tui.upsertTool('b5',{status:'done',label:'bash',summary:'git log -n 10',preview:'ok',details:['$ git log -n 10']});
  tui.appendThinking({durationMs:37_000,tokens:4300,text:'先查 3300 监听，再核对 Tailscale 路由。'});
  tui.append('排查结论如下。',{tone:'assistant'});

  const collapsed=screen(output).join('\n');
  assert.match(collapsed,/▸ 📎 2 attached  \(Ctrl\+O to expand\)/);
  assert.doesNotMatch(collapsed,/shot1\.png|shot2\.jpg/);
  assert.match(collapsed,/● Explored 2 files \(darwin-tui\.mjs, SKILL\.md\)/);
  assert.match(collapsed,/… 2 more actions \(2 commands\)/);
  assert.match(collapsed,/● Explored 1 file \(darwin-runtime\.mjs\)/);
  assert.match(collapsed,/● Ran 3 commands \(git show ×2 · git log\)  \(Ctrl\+O to expand\)/);
  assert.match(collapsed,/▸ Thought for 37s, 4\.3k tokens  \(Ctrl\+O to expand\)/);
  assert.doesNotMatch(collapsed,/先查 3300 监听|tailscale ping|Command exited with code 255/);

  // Ctrl+O expands attachments, every individual tool row + details, and thinking text.
  input.send('\x0f');
  const expanded=terminal(output).all.join('\n');
  assert.match(expanded,/▾ 📎 2 attached[\s\S]*1\. shot1\.png  \(image\/png · 24\.0 KB\)[\s\S]*2\. shot2\.jpg  \(image\/jpeg · 142\.0 KB\)/);
  assert.match(expanded,/✗ bash  ssh -o BatchMode=yes mark-45 true[\s\S]*└ Command exited with code 255/);
  assert.match(expanded,/✓ bash  git log -n 10/);
  assert.match(expanded,/▾ Thought for 37s, 4\.3k tokens[\s\S]*│ 先查 3300 监听，再核对 Tailscale 路由。/);

  // Second Ctrl+O folds cleanly back.
  input.send('\x0f');
  const refolded=screen(output).join('\n');
  assert.match(refolded,/▸ 📎 2 attached  \(Ctrl\+O to expand\)/);
  assert.match(refolded,/● Ran 3 commands \(git show ×2 · git log\)/);
  assert.doesNotMatch(refolded,/先查 3300 监听|shot1\.png/);

  // Switching UI language to zh live updates all chrome and folded labels cleanly.
  tui.setLanguage('zh');
  const zhFolded=screen(output).join('\n');
  assert.match(zhFolded,/▸ 📎 已附带 2 个附件  \(Ctrl\+O 展开\)/);
  assert.match(zhFolded,/● 运行了 3 条命令 \(git show ×2 · git log\)  \(Ctrl\+O 展开\)/);
  assert.match(zhFolded,/▸ 思考了 37s，4\.3k tokens  \(Ctrl\+O 展开\)/);
  assert.match(zhFolded,/Ctrl\+O 详情/);
});

test('live steps checklist renders tree states, activity subtitle, animation and compact fallback',t=>{
  t.mock.timers.enable({apis:['setInterval','Date'],now:1000});
  const {output,tui}=fixture(t,{COLORFGBG:'15;0'});
  output.columns=100;output.rows=24;output.emit('resize');
  tui.append('主对话开始',{tone:'assistant'});
  tui.setSteps([
    {title:'Reproduce all three UI bugs',status:'in_progress'},
    {title:'Fix slash menu pagination',status:'pending'},
    {title:'Add regression tests',status:'pending'},
  ],{activity:'Reading file...'});
  let text=screen(output).join('\n');
  assert.match(text,/  ⠋ 0\/3 steps · Reading file\.\.\.\n  └ ● Reproduce all three UI bugs\n    ○ Fix slash menu pagination\n    ○ Add regression tests/);
  assert.match(output.writes.at(-1),/\x1b\[38;5;214m●\x1b\[0m \x1b\[38;5;214mReproduce all three UI bugs\x1b\[0m/);
  t.mock.timers.tick(80);
  assert.match(screen(output).join('\n'),/  ⠙ 0\/3 steps · Reading file\.\.\./);

  tui.setStepsActivity('Running command...');
  assert.match(screen(output).join('\n'),/  ⠙ 0\/3 steps · Running command\.\.\./);

  tui.setSteps([
    {title:'Reproduce all three UI bugs',status:'done'},
    {title:'Fix slash menu pagination',status:'failed'},
    {title:'Add regression tests',status:'skipped'},
  ],{activity:''});
  text=screen(output).join('\n');
  assert.match(text,/  ✗ 1\/3 steps · Has failed steps\n  └ ✓ Reproduce all three UI bugs\n    ✗ Fix slash menu pagination\n    – Add regression tests/);

  // Compact single-line fallback on short terminals.
  const compact=renderDarwinFrame({columns:80,rows:10,entries:[{text:'hi',tone:'assistant'}],
    steps:[{title:'Step one',status:'done'},{title:'Step two',status:'in_progress'}],stepsActivity:'Searching code...'});
  assert.match(compact.lines.join('\n'),/1\/2 steps · Step two/);

  tui.setSteps([]);
  assert.doesNotMatch(screen(output).join('\n'),/1\/3 steps|Reproduce all three/);
});

test('multi-select checkbox picker filters, toggles with Space, notifies onChange, and supports Enter/Esc',async t=>{
  const {input,output,tui}=fixture(t);
  output.columns=100;output.rows=24;output.emit('resize');
  const changes=[];
  const items=[
    {value:'mode',label:'mode',description:'Permission mode'},
    {value:'model',label:'model',description:'Active model'},
    {value:'git-branch',label:'git-branch',description:'Current Git branch'},
    {value:'total-output-tokens',label:'total-output-tokens',description:'Total output tokens'},
  ];
  const answer=tui.pick({
    title:'Configure Status Line',
    subtitle:'Select which items to display in the status line.',
    items,searchable:true,multi:true,selectedValues:['mode','model'],
    onChange:values=>changes.push(values),
  });
  let text=screen(output).join('\n');
  assert.match(text,/Configure Status Line\nSelect which items to display in the status line\.\nType to search/);
  assert.match(text,/❯ \[x\] mode\s+Permission mode/);
  assert.match(text,/  \[ \] git-branch\s+Current Git branch/);
  assert.match(text,/Space toggle · ↑↓ select · Enter save · Esc cancel/);

  // Space unchecks `mode` and triggers live onChange.
  input.send(' ');
  assert.deepEqual(changes.at(-1),['model']);
  assert.match(screen(output).join('\n'),/❯ \[ \] mode/);

  // Typing filters list while preserving checked state; Space toggles filtered item.
  input.send('output');
  text=screen(output).join('\n');
  assert.match(text,/Filter: output/);
  assert.match(text,/❯ \[ \] total-output-tokens/);
  input.send(' ');
  assert.deepEqual(changes.at(-1),['model','total-output-tokens']);
  assert.match(screen(output).join('\n'),/❯ \[x\] total-output-tokens/);

  input.send('\r');
  assert.deepEqual(await answer,['model','total-output-tokens']);

  // Esc cancels and returns null.
  const cancelled=tui.pick({title:'Configure Status Line',items,searchable:true,multi:true,selectedValues:['mode']});
  input.send(' ');
  input.send('\x1b');
  await wait(60);
  assert.equal(await cancelled,null);
});

test('status line renders only selected items including optional git, vision, token, and version metrics',()=>{
  const base={
    mode:'Auto-edit',model:'fixture/sol',context:'ctx 20%',cwd:'/Users/demo/project/darwin',
    sessionId:'01a29726-29e3-7724-aba1-42ee556a56cb',canCyclePermission:true,
    gitBranch:'main',visionModel:'grok-4.7',speedTier:'ultrafast',contextUsed:'24.0k/128k',
    totalInputTokens:'12.4k',totalOutputTokens:'3.1k',version:'0.1.0',
  };
  const minimal=renderDarwinFrame({columns:140,rows:24,header:{...base,statusLine:['model','session-id']}});
  assert.equal(minimal.lines.at(-1),'fixture/sol  ·  01a29726-29e3-7724-aba1-42ee556a56cb');

  const rich=renderDarwinFrame({
    columns:180,rows:24,
    header:{...base,statusLine:['mode','model','git-branch','vision-model','total-input-tokens','total-output-tokens','darwin-version']},
  });
  assert.equal(rich.lines.at(-1),'● Auto-edit  ·  fixture/sol  ·  git:main  ·  eye:grok-4.7  ·  in 12.4k  ·  out 3.1k  ·  v0.1.0');

  const empty=renderDarwinFrame({columns:120,rows:24,header:{...base,statusLine:[]}});
  assert.equal(empty.lines.at(-1),'');
});
