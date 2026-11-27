import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync,mkdtempSync,mkdirSync,readFileSync,realpathSync,rmSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const python=['/usr/bin/python3','/usr/local/bin/python3'].find(existsSync);
const bin=fileURLToPath(new URL('../bin/darwin.mjs',import.meta.url));
const fixtureCode=String.raw`
import errno, fcntl, os, pty, select, signal, struct, sys, termios, time
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 25, 110, 0, 0))
pid = os.fork()
if pid == 0:
    os.close(master)
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    for fd in range(3): os.dup2(slave, fd)
    if slave > 2: os.close(slave)
    os.execv(sys.argv[1], sys.argv[1:])
os.close(slave)
output = b""
style = os.environ.get("DARWIN_TEST_STYLE", "viewport")
response = 0
offset = 0
initial = "Type a task".encode()
draft = b"viewport fixture task"
after_failure = "No data was sent".encode()
try:
    deadline = time.monotonic() + 7
    while time.monotonic() < deadline:
        ready, _, _ = select.select([master], [], [], 0.1)
        if not ready: continue
        try: block = os.read(master, 65536)
        except OSError as exc:
            if exc.errno == errno.EIO: break
            raise
        if not block: break
        output += block
        view = output[offset:]
        if style != "plain" and response == 0 and initial in view:
            os.write(master, draft + b"\r")
            response = 1
            offset = len(output)
        if style == "missing" and response == 1 and after_failure in view:
            response = 2
        if style != "missing" and response == (0 if style == "plain" else 1) and (b"yes]" in view or b"yes ]" in view):
            if os.environ.get("DARWIN_TEST_PASTE") == "1":
                os.write(master, b"\x1b[200~yes\x1b[201~\r")
                time.sleep(0.10)
            os.write(master, b"no\r")
            response = 3 if style == "plain" else 2
            offset = len(output)
        if style != "plain" and response == 2 and "› ".encode() + draft in view:
            os.write(master, b"\x03/exit\r")
            response = 3
    else:
        raise RuntimeError("PTY fixture timed out")
    _, status = os.waitpid(pid, 0)
    if response != 3: raise RuntimeError("expected terminal state not reached")
    sys.exit(os.waitstatus_to_exitcode(status))
finally:
    sys.stdout.buffer.write(output)
    try: os.kill(pid, signal.SIGTERM)
    except ProcessLookupError: pass
`;
function fixture(t) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'darwin-chat-ui-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const repo=join(dir,'repo'),stateDir=join(dir,'state'),home=join(dir,'home'),config=join(dir,'config.json');
  for(const directory of [repo,stateDir,home])mkdirSync(directory,{mode:0o700});
  // No Git initialization or live configuration: refusal must not open a model or session.
  writeFileSync(config,JSON.stringify({projects:{demo:repo},stateDir,
    defaultModel:{provider:'fixture',id:'local'},
    modelProviders:{fixture:{baseUrl:'http://127.0.0.1:1/v1',allowLocal:true,models:[{id:'local'}]}}}));
  function run({term='xterm-256color',flags=[],paste=false,style='viewport'}={}){
    return spawnSync(python,['-I','-c',fixtureCode,process.execPath,bin,'agent','chat','--project','demo','--config',config,...flags],
      {cwd:repo,env:{...process.env,HOME:home,TERM:term,DARWIN_TEST_PASTE:paste?'1':'0',DARWIN_TEST_STYLE:style},encoding:'utf8',timeout:9000});
  }
  return {run,stateDir,config,repo};
}
const ptyOnly={skip:!python||process.platform==='win32'};
test('modern terminal offers its composer before model consent; refusal starts no session',ptyOnly,t=>{
  const f=fixture(t),result=f.run({paste:true});
  assert.equal(result.status,0,result.stderr+JSON.stringify(result.stdout));
  assert.match(result.stdout,/Type a task…/);
  assert.doesNotMatch(result.stdout,/首次提交时确认|首次发送前确认|本地输入|已配置/);
  assert.match(result.stdout,/fixture\/local/);
  assert.ok(result.stdout.includes(f.repo));
  const version=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
  assert.ok(result.stdout.split(/\r?\n/).some(line=>line.includes('Darwin')&&line.includes(version)));
  assert.doesNotMatch(result.stdout,/\x1b\[48;5;\d+;38;5;\d+m› viewport fixture task/); // Denied draft never becomes a transcript entry.
  assert.match(result.stdout,/Git-tracked files/);
  assert.match(result.stdout,/127\.0\.0\.1:1/);
  assert.ok(result.stdout.indexOf('Type a task…')<result.stdout.indexOf('127.0.0.1:1'));
  assert.equal(existsSync(join(f.stateDir,'agent-chat-v1')),false);
});
test('TERM=dumb and --plain use normal readline even on a large modern PTY',ptyOnly,t=>{
  const f=fixture(t);
  for(const options of [{term:'dumb'},{flags:['--plain']}]){
    const result=f.run({...options,style:'plain'});
    assert.equal(result.status,0,result.stderr+JSON.stringify(result.stdout));
    assert.match(result.stdout,/Darwin will use.*type yes/s);
    assert.doesNotMatch(result.stdout,/等待模型授权|准备中 · 尚未授权/);
  }
  assert.equal(existsSync(join(f.stateDir,'agent-chat-v1')),false);
});

test('unconfigured viewport accepts an input draft and restores it locally for retry',ptyOnly,t=>{
  const f=fixture(t);
  rmSync(f.config);
  const result=f.run({style:'missing'});
  assert.equal(result.status,0,result.stderr+JSON.stringify(result.stdout));
  assert.match(result.stdout,/Unable to send/);
  assert.match(result.stdout,/viewport fixture task/);
  assert.doesNotMatch(result.stdout,/Darwin will use|Darwin 会话/);
  assert.equal(existsSync(join(f.stateDir,'agent-chat-v1')),false);
});
