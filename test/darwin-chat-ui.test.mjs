import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync,mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync } from 'node:fs';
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
response = False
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
        if not response and (b"yes]" in output or b"yes ]" in output):
            if os.environ.get("DARWIN_TEST_PASTE") == "1":
                os.write(master, b"\x1b[200~yes\x1b[201~\r")
                time.sleep(0.10)
            os.write(master, b"no\r")
            response = True
    else:
        raise RuntimeError("PTY fixture timed out")
    _, status = os.waitpid(pid, 0)
    if not response: raise RuntimeError("approval was not exposed")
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
  function run({term='xterm-256color',flags=[],paste=false}={}){
    return spawnSync(python,['-I','-c',fixtureCode,process.execPath,bin,'agent','chat','--project','demo','--config',config,...flags],
      {cwd:repo,env:{...process.env,HOME:home,TERM:term,DARWIN_TEST_PASTE:paste?'1':'0'},encoding:'utf8',timeout:9000});
  }
  return {run,stateDir};
}
const ptyOnly={skip:!python||process.platform==='win32'};
test('modern terminal offers its composer before model consent; refusal starts no session',ptyOnly,t=>{
  const f=fixture(t),result=f.run({paste:true});
  assert.equal(result.status,0,result.stderr+JSON.stringify(result.stdout));
  assert.match(result.stdout,/输入目标或 \/命令/);
  assert.match(result.stdout,/等待模型授权/);
  assert.match(result.stdout,/127\.0\.0\.1:1/);
  assert.ok(result.stdout.indexOf('输入目标或 /命令')<result.stdout.indexOf('127.0.0.1:1'));
  assert.doesNotMatch(result.stdout,/\x1b\[\?1049h/); // Claude-style transcript remains in normal scrollback.
  assert.equal(existsSync(join(f.stateDir,'agent-chat-v1')),false);
});
test('TERM=dumb and --plain use normal readline even on a large modern PTY',ptyOnly,t=>{
  const f=fixture(t);
  for(const options of [{term:'dumb'},{flags:['--plain']}]){
    const result=f.run(options);
    assert.equal(result.status,0,result.stderr+JSON.stringify(result.stdout));
    assert.match(result.stdout,/Darwin 将使用.*输入 yes/s);
    assert.doesNotMatch(result.stdout,/等待模型授权|准备中 · 尚未授权/);
  }
  assert.equal(existsSync(join(f.stateDir,'agent-chat-v1')),false);
});
