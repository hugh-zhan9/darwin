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
function fixture(t){
  const input=new Input(),output=new Output();
  const tui=createDarwinTui({input,output,commands:['/help','/model','/mcp']});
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

test('native transcript is appended once; only the active composer redraws and survives resize',async t=>{
  const {input,output,tui}=fixture(t);
  tui.setHeader({project:'demo',cwd:'/project/demo',model:'grok/fixture',mode:'只读'});
  tui.append('role-body\x1b[2J', {tone:'assistant'});
  const answer=tui.question('Your goal',{kind:'compose'});
  input.send('你好');
  input.send('\n');
  input.send('保留第二行');
  output.columns=19;output.rows=8;output.emit('resize');
  input.send('\r');
  assert.equal(await answer,'你好\n保留第二行');
  tui.close();
  const all=output.writes.join('');
  assert.equal(all.split('role-body').length,2);
  assert.match(all,/Darwin  ·  demo  ·  \/project\/demo  ·  grok\/fixture  ·  只读/);
  assert.match(all,/role-body�\[2J/);
  assert.doesNotMatch(all,/\x1b\[(?:2J|\?1049[hl])/);
  assert.match(all,/\x1b\[\?2004h/);
  assert.match(all,/\x1b\[\?2004l/);
  assert.equal(input.isRaw,false);
  assert.equal(input.paused,true);
  assert.deepEqual(input.transitions,[true,false]);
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
  for(const chunk of ['\x1b[20','0~起始\r\n','末尾\x1b[20','1~'])input.send(chunk);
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
            if not wrote and b'darwin-pty-marker' in observed:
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
    assert b'\x1b[?1049h' not in observed, 'classic transcript must stay on native scrollback'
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
