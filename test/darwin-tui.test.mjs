import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { EventEmitter } from 'node:events';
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
function fixture(t,env={}){
  const input=new Input(),output=new Output();
  const tui=createDarwinTui({input,output,commands:['/help','/model','/mcp'],env});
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

function screen(output){
  const rows=Array(output.rows).fill('');
  let row=0,col=0;
  for(const part of output.writes.join('').split(/(\x1b\[[0-?]*[ -/]*[@-~])/u)){
    if(part==='\x1b[2J'){rows.fill('');continue;}
    const position=/^\x1b\[(\d+);(\d+)H$/.exec(part);
    if(position){row=+position[1]-1;col=+position[2]-1;continue;}
    if(part==='\x1b[K'){
      if(row>=0&&row<rows.length)rows[row]=rows[row].slice(0,col);
    }else if(part&&!part.startsWith('\x1b')&&row>=0&&row<rows.length){
      rows[row]=rows[row].slice(0,col)+part;
      col+=part.length;
    }
  }
  return rows;
}

test('absolute viewport paints a tight header, middle transcript and physical footer through resize',async t=>{
  const {input,output,tui}=fixture(t);
  tui.setHeader({project:'demo',cwd:'/project/demo',model:'grok/fixture',mode:'Read only',effort:'high',version:'0.1'});
  const answer=tui.question('Your goal',{kind:'compose'});
  const initial=screen(output);
  assert.match(initial[0],/^Darwin ·|^Darwin {2}·/);
  assert.match(initial[19],/^─+$/);
  assert.equal(initial[20],'› Type a task…');
  assert.match(initial[21],/^─+$/);
  assert.equal(initial[22],'grok/fixture  ·  /project/demo');
  assert.equal(initial[23],'Read only');
  assert.ok(initial.slice(1,19).every(row=>!row));
  assert.doesNotMatch(initial.join('\n'),/Your goal|Ctrl-J|PgUp/);
  assert.match(output.writes.join(''),/\x1b\[2;90m› Type a task…\x1b\[0m/);
  tui.append('one-role-body\x1b[2J',{tone:'assistant'});
  tui.append('two-tool-body',{tone:'tool'});
  const active=screen(output);
  assert.match(active[1],/one-role-body�\[2J/);
  assert.match(active[2],/two-tool-body/);
  assert.equal(active[20],initial[20]);
  assert.equal(active[23],initial[23]);
  input.send('你好');
  assert.match(output.writes.at(-1),/› 你好/);
  assert.doesNotMatch(output.writes.at(-1),/\x1b\[2;90m› 你好/);
  assert.doesNotMatch(screen(output).join('\n'),/Type a task…/);
  input.send('\n');input.send('保留第二行');
  for (const [columns,rows] of [[48,12],[32,8],[110,30]]) {
    output.columns=columns;output.rows=rows;output.emit('resize');
    const frame=screen(output);
     assert.match(frame.at(-2),/grok\/fixture/);
    assert.match(frame.at(-1),/Read only/);
    assert.match(frame.join('\n'),/保留第二行/);
  }
  input.send('\r');
  assert.equal(await answer,'你好\n保留第二行');
  tui.close();
  const all=output.writes.join('');
  assert.match(all,/\x1b\[\?1049h/);
  assert.match(all,/\x1b\[\?1049l/);
  assert.match(all,/\x1b\[\?2004h/);
  assert.match(all,/\x1b\[\?2004l/);
  assert.equal(input.isRaw,false);
  assert.equal(input.paused,true);
  assert.deepEqual(input.transitions,[true,false]);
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
  const commands=['/model','/mcp'];
  assert.deepEqual(renderDarwinFrame({draft:['/','m'],commands}).suggestions,commands);
  const unicode=renderDarwinFrame({columns:20,draft:['你','e\u0301','🐦'],caret:3});
  assert.equal(unicode.column,8);
  const {input,output,tui}=fixture(t);
  const answer=tui.question('');
  input.send('/mo');
  assert.match(output.writes.at(-1),/Tab \/model/);
  input.send('\t');
  input.send('\r');
  assert.equal(await answer,'/model ');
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
            if not wrote and '› Type a task…'.encode() in observed:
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
    assert observed.endswith(b'\x1b[?25h'), 'cursor not visible after exit'
    assert b'\x1b[?1049h' in observed and b'\x1b[?1049l' in observed, 'alternate buffer not restored'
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
  const result=tui.question('Ignored heading');
  assert.doesNotMatch(output.writes.join(''),/\x1b\[2;90m/);
  assert.equal(screen(output).at(-2),'› Type a task…');
  input.send('内容\r');
  assert.equal(await result,'内容');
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
  assert.match(active,/Type to confirm/);
  assert.match(active,/Confirm each write/);
  input.send('no\r');
  assert.equal(await approval,'no');
});

test('footer keeps a genuine complete session UUID before compacting directory and model',()=>{
  const sessionId='de189fb2-bae6-45b7-b907-651b9bc52202';
  const header={model:'fixture/local-with-a-long-model-name',cwd:'/workspace/projects/a-long-repository',sessionId};
  const wide=renderDarwinFrame({columns:132,rows:30,header});
  assert.equal(wide.lines.at(-1),header.model+'  ·  '+header.cwd+'  ·  '+sessionId);
  for(const columns of [37,40,48,55])
    assert.ok(renderDarwinFrame({columns,rows:25,header}).lines.at(-1).endsWith(sessionId));
  assert.ok(!renderDarwinFrame({columns:26,rows:14,header}).lines.at(-1).includes(sessionId.slice(0,8)));
  assert.ok(!renderDarwinFrame({columns:112,rows:30,header:{...header,sessionId:''}}).lines.at(-1).includes(sessionId));
});

test('transcript visually separates user, model, tools and non-persistent pending state',t=>{
  const {tui,output}=fixture(t,{COLORFGBG:'0;15'});
  tui.setHeader({cwd:'/repo/demo',model:'fixture/local',mode:'Chat only',state:'Working'});
  tui.append('用户提问',{tone:'user'});
  tui.setHeader({modelPending:true});
  let visible=screen(output).join('\n');
  assert.match(visible,/^› 用户提问/m);
  assert.match(visible,/Pondering…/);
  assert.doesNotMatch(visible,/^● /m);
  assert.match(output.writes.join(''),/\x1b\[48;5;254;38;5;235m› /);
  tui.setHeader({modelPending:false});
  tui.append('读取返回摘要',{tone:'tool'});
  tui.append('模型答复',{tone:'assistant'});
  visible=screen(output).join('\n');
  assert.doesNotMatch(visible,/Pondering…|工具  |你  |Darwin Darwin/);
  assert.match(visible,/^  读取返回摘要/m);
  assert.match(visible,/^● 模型答复/m);
  assert.equal(screen(output).at(-2),'fixture/local  ·  /repo/demo');
  assert.match(screen(output).at(-1),/Chat only/);
});


test('shows the exact English retry ordinal only while an actual request is pending',t=>{
  const {tui,output}=fixture(t);
  tui.setHeader({modelPending:true,modelRetry:{attempt:7,maxRetries:10}});
  assert.match(screen(output).join('\n'),/… Retrying 7\/10/);
  tui.setHeader({modelPending:true,modelRetry:{attempt:11,maxRetries:10}});
  assert.match(screen(output).join('\n'),/Pondering…/);
  tui.setHeader({modelPending:false,modelRetry:null});
  assert.doesNotMatch(screen(output).join('\n'),/Pondering|Retrying/);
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
  input.send('\x1b[Z');assert.equal(cycles,0);
  input.send('\x1b');await wait(60);
  assert.match(screen(output).join('\n'),/› \/mo/);
  assert.doesNotMatch(screen(output).join('\n'),/Tab \/model/);
  input.send('\x1b[Z');assert.equal(cycles,1);
  input.send('\r');assert.equal(await compose,'/mo');
  const approval=tui.question('Exact approval',{kind:'approval'});
  input.send('\x1b[Z');assert.equal(cycles,1);
  input.send('\x1b');await wait(60);assert.equal(await approval,null);
  assert.equal(stopped,undefined);
  input.send('\x1b');await wait(60);assert.equal(stopped,'escape');
});
