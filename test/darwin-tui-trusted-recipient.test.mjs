import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeDarwinModel } from '../src/darwin-chat-http.mjs';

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

async function setup(t,{trust='matching',historyScenario=false,permissionScenario=false,bypassScenario=false,activityScenario=false,args=[]}={}) {
  // Keep exact-path assertions within the 115-column fixture on macOS, where
  // the default TMPDIR's long /var/folders path legitimately wraps the header.
  const temp=realpathSync(mkdtempSync(join(process.platform==='darwin'?'/tmp':tmpdir(),'darwin-tui-project-')));
  const stateDir=join(temp,'state'), home=join(temp,'home'), config=join(temp,'config.json');
  const projects={left:join(temp,'left'),right:join(temp,'right'),third:join(temp,'third')};
  for(const dir of [stateDir,home,...Object.values(projects)])mkdirSync(dir,{mode:0o700});
  for(const dir of Object.values(projects))execFileSync('/usr/bin/git',['-C',dir,'init','-q']);
  const cwd=projects.right;
  const sourcePath='fixture-private-source.mjs', privateText='unique-file-content-that-must-not-be-sent-before-exact-permission';
  writeFileSync(join(cwd,sourcePath),`export const value = '${privateText}';\n`);
  execFileSync('/usr/bin/git',['-C',cwd,'add',sourcePath]);
  if(permissionScenario||bypassScenario)execFileSync('/usr/bin/git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture']);
  const requests=[];
  let releaseAnswer;
  const holdAnswer=new Promise(resolve=>{releaseAnswer=resolve;});
  const reasoningSentinel='INTERNAL-PROVIDER-REASONING-MUST-NOT-BE-DISPLAYED';
  const server=createServer(async(req,res)=>{
    try {
      let json='';
      for await (const chunk of req)json+=chunk;
      requests.push(JSON.parse(json));
      const finish=text=>({action:'finish',args:{text}});
      const fileRead={action:'read',args:{path:sourcePath}};
      const last=payload(requests.at(-1)).observations?.at(-1);
      const edit={action:'edit',args:{path:sourcePath,digest:last?.result?.digest??'0'.repeat(64),find:privateText,replace:'fixture clean value'}};
      const action=bypassScenario?([fileRead,edit,finish('bypass edit completed')][requests.length-1]??finish('bypass ended')):
        permissionScenario?([finish('permission test ready'),edit,finish('plan rejected the edit'),
        fileRead,edit,finish('clean edit completed')][requests.length-1]??finish('unexpected')):historyScenario?
        ([finish('fixture pure answer'),fileRead,finish('fixture file answer'),finish('fixture follow-up answer'),
          finish('fixture fresh answer')][requests.length-1]??finish('unexpected')):
        requests.length===1?fileRead:finish('fixture-project-reply');
      if(activityScenario&&requests.length===2)await holdAnswer;
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({
        choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(action),...(activityScenario?{reasoning_content:reasoningSentinel}:{})}}],
      }));
    } catch {res.writeHead(400);res.end();}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  let child;
  t.after(async()=>{
    releaseAnswer();
    if(child?.exitCode===null)child.kill();
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    rmSync(temp,{force:true,recursive:true});
  });
  const settings={projects,stateDir,
    modelProviders:{fixture:{baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',allowLocal:true,models:[{id:'local'}]}},
    defaultModel:{provider:'fixture',id:'local'}};
  const {binding}=describeDarwinModel(settings);
  settings.trustedChatRecipient={provider:'fixture',id:'local',binding:trust==='matching'?binding:'0'.repeat(64)};
  writeFileSync(config,JSON.stringify(settings),{mode:0o600});
  // Use a copied entrypoint so the bare command really consults this test's
  // default config, with the source packages symlinked read-only.
  const runtime=join(temp,'runtime'), binDir=join(runtime,'bin'), entry=join(binDir,'darwin.mjs');
  mkdirSync(binDir,{recursive:true,mode:0o700});
  const target=process.env.DARWIN_TUI_TEST_BIN??defaultBin, {copyFileSync,symlinkSync}=await import('node:fs');
  const {dirname,resolve}=await import('node:path');
  const source=resolve(dirname(target),'..');
  copyFileSync(target,entry);copyFileSync(config,join(runtime,'config.json'));
  for (const name of ['src','packages','package.json'])symlinkSync(join(source,name),join(runtime,name));
  child=spawn(python,['-I','-c',ptyDriver,process.execPath,entry,...args],{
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
  return {cwd,stateDir,child,requests,releaseAnswer,reasoningSentinel,log,raw:()=>out,waitFor,sourcePath,privateText,send:text=>child.stdin.write(text)};
}


const requiresPty={skip:!python||process.platform==='win32',timeout:14_000};
const oneGoal='hello from a fact-free synthetic draft';
const payload=request=>JSON.parse(request.messages.at(-1).content);
async function start(f){
  await f.waitFor(/Type a task…/);
  assert.equal(f.requests.length,0);
  f.send(oneGoal+'\r');
}
async function stop(f){
  const exited=once(f.child,'exit');
  f.send('/quit\r');
  assert.equal((await exited)[0],0);
}
function assertFirst(f){
  assert.equal(f.requests.length,1);
  const input=payload(f.requests[0]);
  assert.equal(input.goal,oneGoal);
  assert.ok(!JSON.stringify(f.requests[0]).includes(f.sourcePath));
  assert.ok(!JSON.stringify(f.requests[0]).includes(f.privateText));
  assert.ok(!JSON.stringify(f.requests[0]).includes(f.cwd));
  assert.ok(!input.history?.length);
  assert.ok(!input.observations?.length);
}

test('trusted exact recipient sends one typed goal; declining file sharing returns a redacted observation',requiresPty,async t=>{
  const f=await setup(t);
  await start(f);
  await f.waitFor(/fixture-private-source\.mjs/);
  await f.waitFor(/Type to confirm/);
  assertFirst(f);
  f.send('no\r');
  await f.waitFor(/fixture-project-reply/);
  assert.equal(f.requests.length,2);
  const response=JSON.stringify(f.requests[1]);
  assert.ok(!response.includes(f.privateText));
  assert.ok(!response.includes(f.sourcePath));
  assert.ok(!response.includes(f.cwd));
  assert.ok(payload(f.requests[1]).observations?.length>0);
  await stop(f);
});

test('stale trusted binding does not speak without exact destination consent and does not grant project read',requiresPty,async t=>{
  const f=await setup(t,{trust:'stale'});
  await start(f);
  await f.waitFor(/127\.0\.0\.1:/);
  await f.waitFor(/Type to confirm/);
  assert.equal(f.requests.length,0);
  f.send('yes\r');
  await f.waitFor(/fixture-private-source\.mjs/);
  await f.waitFor(/Type to confirm/);
  assertFirst(f);
  f.send('yes\r');
  await f.waitFor(/fixture-project-reply/);
  assert.equal(f.requests.length,2);
  const observation=JSON.stringify(payload(f.requests[1]).observations);
  assert.ok(observation.includes(f.sourcePath));
  assert.ok(observation.includes(f.privateText));
  await stop(f);
});

test('same window remembers only pure chat; file turn and cleared history never enter later requests',requiresPty,async t=>{
  const f=await setup(t,{historyScenario:true});await start(f);
  await f.waitFor(/fixture pure answer/);
  assertFirst(f);
  f.send('explicit fixture file request\r');
  await f.waitFor(/Type to confirm/);
  assert.deepEqual(payload(f.requests[1]).history,[{prompt:oneGoal,answer:'fixture pure answer'}]);
  f.send('yes\r');
  await f.waitFor(/fixture file answer/);
  assert.ok(JSON.stringify(payload(f.requests[2]).observations).includes(f.privateText));
  f.send('ordinary fixture follow-up\r');
  await f.waitFor(/fixture follow-up answer/);
  const next=payload(f.requests[3]);
  assert.deepEqual(next.history,[{prompt:oneGoal,answer:'fixture pure answer'}]);
  for(const privateValue of ['explicit fixture file request','fixture file answer',f.sourcePath,f.privateText,f.cwd])
    assert.ok(!JSON.stringify(next).includes(privateValue));
  f.send('/clear\r');
  await f.waitFor(/Chat context cleared/);
  f.send('new fixture question\r');
  await f.waitFor(/fixture fresh answer/);
  assert.deepEqual(Object.keys(payload(f.requests[4])).sort(),['capabilities','goal','role']);
  await stop(f);
});

test('footer has no pre-created id and tracks the persisted session through clear, resume, and fork',requiresPty,async t=>{
  const f=await setup(t,{historyScenario:true});
  await f.waitFor(/Type a task…/);
  await f.waitFor(/fixture\/local/);
  const uuid=/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/;
  const footerIds=()=>[...f.raw().matchAll(/\x1b\[29;1H(?:\x1b\[[0-9;]+m)?([^\x1b]*)/g)]
    .map(match=>match[1].match(uuid)?.[0]).filter(Boolean);
  const journal=join(f.stateDir,'agent-chat-v1');
  assert.deepEqual(footerIds(),[]);
  assert.equal(existsSync(journal),false);
  f.send(oneGoal+'\r');
  await f.waitFor(/fixture pure answer/);
  await f.waitFor(/Type a task…/);
  const first=footerIds().at(-1);
  assert.match(first??'',uuid);
  assert.equal(JSON.parse(readFileSync(join(journal,first,'session.json'),'utf8')).id,first);
  f.send('/clear\r');
  await f.waitFor(/Chat context cleared/);
  await f.waitFor(/Type a task…/);
  const second=footerIds().at(-1);
  assert.match(second??'',uuid);assert.notEqual(second,first);
  assert.equal(JSON.parse(readFileSync(join(journal,second,'session.json'),'utf8')).id,second);
  f.send('/resume '+first+'\r');
  await f.waitFor(/Type to confirm/);
  f.send('yes\r');
  await f.waitFor(/Type a task…/);
  assert.equal(footerIds().at(-1),first);
  f.send('/fork\r');
  await f.waitFor(/Type to confirm/);
  f.send('yes\r');
  await f.waitFor(/Chat forked/);
  await f.waitFor(/Type a task…/);
  const third=footerIds().at(-1);
  assert.match(third??'',uuid);assert.notEqual(third,first);assert.notEqual(third,second);
  assert.deepEqual(readdirSync(journal).sort(),[first,second,third].sort());
  assert.equal(JSON.parse(readFileSync(join(journal,third,'session.json'),'utf8')).id,third);
  assert.doesNotMatch(JSON.stringify(f.requests),uuid);
  await stop(f);
});

test('actual terminal defaults to Manual, Shift+Tab enters Plan, and Accept edits requires local opt-in plus separate disclosure',
  requiresPty,async t=>{
    const f=await setup(t,{permissionScenario:true});
    await start(f);
    await f.waitFor(/permission test ready/);
    await f.waitFor(/Type a task…/);
    assert.match(f.log(),/Manual.*Confirm each edit/);
    f.send('\x1b[Z');
    await f.waitFor(/Plan.*Explore without edits/);
    f.send('fixture planning only\r');
    await f.waitFor(/plan rejected the edit/);
    await f.waitFor(/Type a task…/);
    assert.ok(!payload(f.requests[1]).capabilities.includes('edit'));
    assert.match(readFileSync(join(f.cwd,f.sourcePath),'utf8'),/unique-file-content/);
    f.send('/permissions accept-edits\r');
    await f.waitFor(/Type to confirm/);
    assert.match(f.log(),/Enable Accept edits for this session only/);
    assert.equal(f.requests.length,3);
    f.send('yes\r');
    // The renderer can emit the composer and permission footer in the same
    // paint, where cursor-row ordering places the composer first.
    await f.waitFor(/(?:Type a task…[\s\S]*?Accept edits[^\n]*Scoped edits only|Accept edits[^\n]*Scoped edits only[\s\S]*?Type a task…)/);
    f.send('fixture clean target edit\r');
    await f.waitFor(/Type to confirm/);
    assert.equal(f.requests.length,4);
    assert.ok(!JSON.stringify(f.requests[3]).includes(f.privateText));
    f.send('yes\r');
    await f.waitFor(/clean edit completed/);
    assert.equal(f.requests.length,6);
    assert.match(readFileSync(join(f.cwd,f.sourcePath),'utf8'),/fixture clean value/);
    await stop(f);
  });

test('bypass requires launch consent, edits the approved tracked preimage without asking again, and does not persist',
  {...requiresPty,skip:requiresPty.skip||process.getuid?.()===0},async t=>{
    const f=await setup(t,{bypassScenario:true,args:['--dangerously-skip-permissions']});
    const target=join(f.cwd,f.sourcePath), dirty='// existing uncommitted fixture content';
    writeFileSync(target,readFileSync(target,'utf8')+dirty+'\n');
    await start(f);
    await f.waitFor(/Enable permission bypass for this session/);
    await f.waitFor(/Type to confirm/);
    assert.equal(f.requests.length,0);
    f.send('yes\r');
    await f.waitFor(/Type to confirm/);
    assert.equal(f.requests.length,1);
    assertFirst(f);
    assert.match(f.log(),/bypass permissions on/);
    f.send('yes\r');
    await f.waitFor(/bypass edit completed/);
    assert.equal(f.requests.length,3);
    assert.match(readFileSync(target,'utf8'),/fixture clean value/);
    assert.ok(readFileSync(target,'utf8').includes(dirty));
    f.send('/clear\r');
    await f.waitFor(/Chat context cleared/);
    await f.waitFor(/Manual.*Confirm each edit/);
    f.send('/permissions bypass\r');
    await f.waitFor(/Permission mode is unavailable/);
    await stop(f);
  });

test('declining the launch bypass sends no model request and leaves the worktree untouched',
  {...requiresPty,skip:requiresPty.skip||process.getuid?.()===0},async t=>{
    const f=await setup(t,{bypassScenario:true,args:['--dangerously-skip-permissions']});
    await start(f);
    await f.waitFor(/Type to confirm/);
    const exited=once(f.child,'exit');
    f.send('no\r');
    assert.equal((await exited)[0],0);
    assert.equal(f.requests.length,0);
    assert.match(readFileSync(join(f.cwd,f.sourcePath),'utf8'),/unique-file-content/);
  });

test('real terminal shows an observed tool receipt ahead of the answer and expands authorized local tool output via Ctrl+O',requiresPty,async t=>{
  const f=await setup(t,{activityScenario:true});
  await start(f);
  await f.waitFor(/fixture-private-source\.mjs/);
  await f.waitFor(/Type to confirm/);
  f.send('yes\r');
  await f.waitFor(/Read fixture-private-source\.mjs/);
  await f.waitFor(/Ctrl\+O for details/);
  assert.ok(!f.log().includes(f.privateText));
  assert.ok(!f.log().includes(f.reasoningSentinel));
  assert.ok(!f.log().includes('fixture-project-reply'));
  f.send('\x0f');
  await f.waitFor(/unique-file-content-that-must-not-be-sent-before-exact-permission/);
  f.releaseAnswer();
  await f.waitFor(/fixture-project-reply/);
  assert.ok(!f.log().includes(f.reasoningSentinel));
  assert.equal(f.requests.length,2);
  await stop(f);
});
