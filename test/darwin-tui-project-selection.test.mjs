import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const python=['/usr/bin/python3','/usr/local/bin/python3'].find(existsSync);
const defaultBin=fileURLToPath(new URL('../bin/darwin.mjs',import.meta.url));
const ptyDriver=String.raw`
import errno, fcntl, os, pty, select, signal, struct, sys, termios
pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(1, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 115, 0, 0))
    os.execvpe(sys.argv[1], sys.argv[1:], os.environ)
try:
    for _ in range(1000):
        if not select.select([fd, 0], [], [], .05)[0]: continue
        if 0 in select.select([0],[],[],0)[0]:
            incoming = os.read(0,65536)
            if not incoming: break
            os.write(fd,incoming)
        if fd in select.select([fd],[],[],0)[0]:
            try: out = os.read(fd,65536)
            except OSError as e:
                if e.errno == errno.EIO: break
                raise
            if not out: break
            os.write(1,out)
    _, status = os.waitpid(pid,0)
    sys.exit(os.waitstatus_to_exitcode(status))
finally:
    try: os.kill(pid,signal.SIGTERM)
    except ProcessLookupError: pass
`;

async function setup(t,{nested=false,attemptCrossScope=false}={}) {
  // Keep exact-path assertions within the 115-column fixture on macOS, where
  // the default TMPDIR's long /var/folders path legitimately wraps the header.
  const temp=realpathSync(mkdtempSync(join(process.platform==='darwin'?'/tmp':tmpdir(),'darwin-tui-project-')));
  const stateDir=join(temp,'state'), home=join(temp,'home'), config=join(temp,'config.json');
  const projects={left:join(temp,'left'),right:join(temp,'right'),third:join(temp,'third')};
  for(const dir of [stateDir,home,...Object.values(projects)])mkdirSync(dir,{mode:0o700});
  for(const dir of Object.values(projects))execFileSync('/usr/bin/git',['-C',dir,'init','-q']);
  const cwd=nested?join(projects.right,'nested'):temp;
  if(nested)mkdirSync(cwd);
  if(attemptCrossScope){
    writeFileSync(join(projects.right,'outside.txt'),'OUTSIDE_FIXTURE_MARKER');
    writeFileSync(join(cwd,'inside.txt'),'INSIDE_FIXTURE_MARKER');
    execFileSync('/usr/bin/git',['-C',projects.right,'add','outside.txt','nested/inside.txt']);
  }
  const requests=[];
  const server=createServer(async(req,res)=>{
    try {
      let json='';
      for await (const chunk of req)json+=chunk;
      requests.push(JSON.parse(json));
      const actions=[
        {action:'read',args:{path:'../outside.txt'}},
        {action:'list',args:{}},
        {action:'read',args:{path:'inside.txt'}},
      ];
      const action=attemptCrossScope&&actions[requests.length-1]||(!nested&&requests.length===1?
        {action:'list',args:{}}:{action:'finish',args:{text:'fixture-project-reply'}});
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({
        choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(action)}}],
      }));
    } catch {res.writeHead(400);res.end();}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  let child;
  t.after(async()=>{
    if(child?.exitCode===null)child.kill();
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    rmSync(temp,{force:true,recursive:true});
  });
  writeFileSync(config,JSON.stringify({projects,stateDir,
    modelProviders:{fixture:{baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',allowLocal:true,models:[{id:'local'}]}},
    defaultModel:{provider:'fixture',id:'local'}}),{mode:0o600});
  // Use a copied entrypoint so the bare command really consults this test's
  // default config, with the source packages symlinked read-only.
  const runtime=join(temp,'runtime'), binDir=join(runtime,'bin'), entry=join(binDir,'darwin.mjs');
  mkdirSync(binDir,{recursive:true,mode:0o700});
  const target=process.env.DARWIN_TUI_TEST_BIN??defaultBin, {copyFileSync,symlinkSync}=await import('node:fs');
  const {dirname,resolve}=await import('node:path');
  const source=resolve(dirname(target),'..');
  copyFileSync(target,entry);copyFileSync(config,join(runtime,'config.json'));
  for (const name of ['src','packages','package.json'])symlinkSync(join(source,name),join(runtime,name));
  child=spawn(python,['-I','-c',ptyDriver,process.execPath,entry],{
    cwd,env:{...process.env,HOME:home,TERM:'xterm-256color'},stdio:['pipe','pipe','pipe'],
  });
  child.stdout.setEncoding('utf8');
  let out='', consumed=0;
  child.stdout.on('data',chunk=>{out+=chunk;});
  const log=()=>out.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').replace(/\r/g,'');
  function waitFor(regex) {
    return new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>{cleanup();reject(new Error('Missing '+regex+' in PTY output:\n'+log().slice(-4000)));},3000);
      const check=()=>{
        const text=log(), part=text.slice(consumed), match=regex.exec(part);
        if(match){consumed+=match.index+match[0].length;cleanup();resolve(match);}
      };
      const stopped=()=>{cleanup();reject(new Error('PTY closed while waiting for '+regex+'\n'+log()));};
      const cleanup=()=>{clearTimeout(timeout);child.stdout.off('data',check);child.off('exit',stopped);};
      child.stdout.on('data',check);child.on('exit',stopped);check();
    });
  }
  return {cwd,stateDir,child,requests,log,waitFor,send:text=>child.stdin.write(text)};
}

function exact(text){return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));}

for(const nested of [false,true])test(`bare TUI is ready in the exact ${nested?'nested Git':'non-Git shared parent'} cwd without choosing a project`,
  {skip:!python||process.platform==='win32',timeout:14_000},async t=>{
    const f=await setup(t,{nested});
    await f.waitFor(/Type a task/);
    await f.waitFor(exact(f.cwd));
    if(nested)await f.waitFor(/fixture\/local/);
    assert.doesNotMatch(f.log(),/模型未连接|尚未授权|已配置|本地输入|首次发送前确认|127\.0\.0\.1/);
    assert.doesNotMatch(f.log(),/请输入项目编号|\d+\. (?:left|right|third)|选择 Darwin 项目|Darwin will use/);
    assert.equal(f.requests.length,0);
    assert.ok(!existsSync(join(f.stateDir,'agent-chat-v1')));
    const marker='unique fixture draft';
    f.send(marker+'\r');
    await f.waitFor(/Type to confirm/);
    assert.equal(f.requests.length,0);
    f.send('no\r');
    await f.waitFor(/unique fixture draft/);
    assert.equal(f.requests.length,0);

    f.send(' recovered\r');
    await f.waitFor(/Type to confirm/);
    assert.equal(f.requests.length,0);
    f.send('yes\r');
    await f.waitFor(/fixture-project-reply/);
    assert.equal(f.requests.length,nested?1:2);
    const request=JSON.parse(f.requests[0].messages.at(-1).content);
    assert.equal(request.goal,marker+' recovered');
    assert.deepEqual(request.capabilities,['list','search','read','edit','check','finish','ask']);
    if(!nested){
      const fallback=JSON.parse(f.requests[1].messages.at(-1).content);
      assert.equal(fallback.observations.at(-1).result.outcome,'rejected');
      assert.ok(!JSON.stringify(fallback).includes(f.cwd));
      assert.doesNotMatch(f.log(),/Action: "list"/);
    }
    assert.doesNotMatch(f.log(),/请输入项目编号|\d+\. (?:left|right|third)|选择 Darwin 项目/);
    const exited=once(f.child,'exit');
    f.send('/quit\r');
    assert.equal((await exited)[0],0);
});

test('nested Git cwd cannot read ancestor files and lists only tracked paths relative to cwd',
  {skip:!python||process.platform==='win32',timeout:14_000},async t=>{
    const f=await setup(t,{nested:true,attemptCrossScope:true});
    await f.waitFor(/Type a task/);
    await f.waitFor(exact(f.cwd));
    f.send('inspect this directory\r');
    await f.waitFor(/Type to confirm/);
    f.send('yes\r'); // Text only.
    await f.waitFor(/Action: "list"/);
    await f.waitFor(/Type to confirm/);
    f.send('yes\r');
    await f.waitFor(/Action: "read"/);
    await f.waitFor(/Type to confirm/);
    f.send('yes\r');
    await f.waitFor(/fixture-project-reply/);
    const payloads=f.requests.map(row=>JSON.parse(row.messages.at(-1).content));
    assert.equal(payloads.length,4);
    assert.equal(payloads[1].observations.at(-1).result.outcome,'rejected');
    assert.deepEqual(payloads[2].observations.at(-1).result.paths,['inside.txt']);
    assert.match(JSON.stringify(payloads[3].observations.at(-1)),/INSIDE_FIXTURE_MARKER/);
    assert.doesNotMatch(JSON.stringify(payloads),/OUTSIDE_FIXTURE_MARKER/);
    const exited=once(f.child,'exit');
    f.send('/quit\r');
    assert.equal((await exited)[0],0);
  });
