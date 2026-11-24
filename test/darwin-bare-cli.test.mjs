import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { describeDarwinModel } from '../src/darwin-chat-http.mjs';
import { runDarwinChat } from '../src/darwin-chat.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const python=['/usr/bin/python3','/usr/local/bin/python3'].find(existsSync);
const cc=['/usr/bin/cc','/usr/bin/clang'].find(existsSync);
const forbidPi='data:text/javascript,'+encodeURIComponent(`
  import{registerHooks}from'node:module';
  registerHooks({resolve(specifier,context,next){
    if(specifier.includes('@earendil-works/pi')||specifier.includes('darwin-chat-pi'))
      throw Error('NATIVE_DARWIN_MUST_NOT_LOAD_PI');
    return next(specifier,context);
  }});
`);
const localProvider=(id,port=1)=>({baseUrl:'http://127.0.0.1:'+port+'/v1',allowLocal:true,models:[{id}]});
const nativeModels={
  defaultModel:{provider:'offline-a',id:'one'},
  modelProviders:{'offline-a':localProvider('one'),'offline-b':localProvider('two')},
};
const ptyCode=String.raw`
import errno, os, pty, re, select, signal, sys, time
sep = sys.argv.index("--")
steps = list(zip(sys.argv[1:sep:2], sys.argv[2:sep:2]))
pid, fd = pty.fork()
if pid == 0:
    os.execvpe("darwin", ["darwin", *sys.argv[sep+1:]], os.environ)
out = b""
pos = 0
deadline = time.monotonic() + 8
try:
    while time.monotonic() < deadline:
        ready, _, _ = select.select([fd], [], [], 0.1)
        if not ready: continue
        try: block = os.read(fd, 65536)
        except OSError as exc:
            if exc.errno == errno.EIO: break
            raise
        if not block: break
        out += block
        while steps and out.find(steps[0][0].encode(), pos) != -1:
            marker, reply = steps.pop(0)
            pos = out.index(marker.encode(), pos) + len(marker.encode())
            if reply.startswith("model:"):
                label = reply.split(":", 1)[1]
                reply = "/model " + re.search(rb'\n([0-9]+)\. "' + re.escape(label.encode()) + rb'"', out).group(1).decode()
            if reply.startswith("session:"):
                sid = reply.split(":", 1)[1]
                reply = re.search(rb'\n([0-9]+)\. ' + re.escape(sid.encode()) + rb' ', out).group(1).decode()
            os.write(fd, reply.encode() + b"\n")
    else:
        raise RuntimeError("PTY fixture timed out")
    if steps: raise RuntimeError("PTY prompts not reached")
    _, status = os.waitpid(pid, 0)
    sys.exit(os.waitstatus_to_exitcode(status))
finally:
    sys.stdout.buffer.write(out)
    try: os.kill(pid, signal.SIGTERM)
    except ProcessLookupError: pass
`;

function fixture(t) {
  // macOS temp directories may have /var or /tmp aliases; the production
  // project and diagnostic fixtures operate on canonical local paths.
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'darwin-bare-cli-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const runtime=join(dir,'app'), entry=join(runtime,'bin','darwin.mjs'), path=join(dir,'path');
  const outer=join(dir,'outer'), inner=join(outer,'inner'), elsewhere=join(dir,'elsewhere'), stateDir=join(dir,'state');
  for(const p of [inner,elsewhere,stateDir,join(runtime,'bin'),path])mkdirSync(p,{recursive:true,mode:0o700});
  for(const p of ['src','packages','package.json'])symlinkSync(join(root,p),join(runtime,p));
  copyFileSync(join(root,'bin','darwin.mjs'),entry);chmodSync(entry,0o755);
  symlinkSync(entry,join(path,'darwin'));
  const home=join(dir,'home'),profile=join(home,'pi');
  mkdirSync(profile,{recursive:true,mode:0o700});
  writeFileSync(join(profile,'settings.json'),'INVALID_PI_PROFILE_SENTINEL');
  const env={...process.env,HOME:home,PI_CODING_AGENT_DIR:profile,NODE_OPTIONS:'--import='+forbidPi,PATH:path+':'+process.env.PATH};
  function config(overrides={}) {
    writeFileSync(join(runtime,'config.json'),JSON.stringify({projects:{outer,inner},stateDir,...nativeModels,...overrides}),{mode:0o600});
  }
  function command(args=[],cwd=elsewhere) {
    return spawnSync('darwin',args,{cwd,env,encoding:'utf8',input:'yes\n',timeout:8000});
  }
  function interactive(cwd,steps=[],args=[]) {
    return spawnSync(python,['-I','-c',ptyCode,...steps.flat(),'--',...args],{cwd,env,encoding:'utf8',timeout:10000});
  }
  function interactiveAsync(cwd,steps=[],args=[]) {
    return promisify(execFile)(python,['-I','-c',ptyCode,...steps.flat(),'--',...args],
      {cwd,env,encoding:'utf8',timeout:10000});
  }
  return {outer,inner,elsewhere,stateDir,home,config,command,interactive,interactiveAsync,configPath:join(runtime,'config.json')};
}

test('the actual darwin command keeps pipes and explicit options out of chat',t=>{
  const f=fixture(t);
  const bare=f.command(), help=f.command(['--help']), version=f.command(['--version']);
  assert.equal(bare.status,0,bare.stderr);
  assert.equal(bare.stdout,help.stdout);
  assert.match(bare.stdout,/用法：darwin/);
  assert.doesNotMatch(bare.stdout,/Continue\?/);
  assert.equal(version.status,0,version.stderr);
  assert.equal(version.stdout.trim(),JSON.parse(readFileSync(join(root,'package.json'),'utf8')).version);
});

test('explicit gateway status still dispatches without consulting a live LaunchAgent',()=>{
  const entry=new URL('../bin/darwin.mjs',import.meta.url).href;
  const status={installed:false,state:'not-loaded'};
  const actual=spawnSync(process.execPath,['--input-type=module','-e',`
    import { main } from ${JSON.stringify(entry)};
    let calls=0;
    await main(['status','--json'],{status:()=>{calls++;return ${JSON.stringify(status)};}});
    if(calls!==1) process.exitCode=2;
  `],{encoding:'utf8',timeout:8000});
  assert.equal(actual.status,0,actual.stderr);
  assert.deepEqual(JSON.parse(actual.stdout),status);
});

const requiresPty={skip:!python||process.platform==='win32'};
test('bare PATH command uses its exact working directory and asks before any provider or write',requiresPty,t=>{
  const f=fixture(t);f.config();
  const actual=f.interactive(f.inner,[['Continue?','no']]);
  assert.equal(actual.status,0,actual.stderr);
  assert.ok(actual.stdout.includes('Darwin · '+f.inner+'（当前目录；'));
  assert.doesNotMatch(actual.stdout,/选择 Darwin 项目|Darwin 会话|应用此修改/);
  assert.equal(existsSync(join(f.stateDir,'agent-chat-v1')),false);
});

test('bare PATH command uses an unregistered cwd without choosing a configured project',requiresPty,t=>{
  const f=fixture(t);f.config();
  const chosen=f.interactive(f.elsewhere,[['Continue?','no']]);
  assert.equal(chosen.status,0,chosen.stderr);
  assert.ok(chosen.stdout.includes('Darwin · '+f.elsewhere));
  assert.match(chosen.stdout,/No project files will be read/);
  assert.doesNotMatch(chosen.stdout,/选择 Darwin 项目|请输入项目编号/);
});

test('bare PATH command gives setup guidance without claiming a model when setup is incomplete',requiresPty,t=>{
  const f=fixture(t);
  const missing=f.interactive(f.inner);
  assert.equal(missing.status,1,missing.stderr);
  assert.match(missing.stdout,/stateDir.*darwin agent setup.*无需配置项目/);
  const logs=f.command(['agent','logs','--lines','4'],f.inner);
  assert.equal(logs.status,0,logs.stderr);
  assert.match(logs.stdout,/"event":"cli-error".*"phase":"config".*"errorCode":"config_error"/);
  assert.doesNotMatch(logs.stdout,/config\.json|Git 项目绝对路径/);
  f.config({modelProviders:undefined,defaultModel:undefined,piProvider:'legacy-only',piModel:'old'});
  const fallback=f.interactive(f.inner);
  assert.equal(fallback.status,1,fallback.stdout);
  assert.match(fallback.stdout,/darwin agent setup|modelProviders/);
  assert.doesNotMatch(fallback.stdout,/legacy-only|INVALID_PI_PROFILE_SENTINEL|Continue\?/);
});

test('bare PATH command reaches chat with no Pi package or valid Pi profile',requiresPty,t=>{
  const f=fixture(t);
  f.config();
  const init=spawnSync('/usr/bin/git',['-C',f.inner,'init','-q'],{encoding:'utf8'});
  assert.equal(init.status,0,init.stderr);
  const run=f.interactive(f.inner,[['Continue?','yes'],['你：','/quit']]);
  assert.equal(run.status,0,run.stderr);
  assert.match(run.stdout,/Darwin 会话 .*你：/s);
  assert.match(run.stdout,/\/quit/);
  assert.doesNotMatch(run.stdout,/检查失败|Darwin \[answered\]/);
  assert.equal(existsSync(join(f.stateDir,'agent-chat-v1')),true);
});


test('real PATH PTY dispatches a model turn over native HTTP using isolated inline auth with Pi imports blocked',requiresPty,async t=>{
  const f=fixture(t), requests=[], key='synthetic-inline-pty-only-7b3d8c';
  const fixtureServer=createServer(async(req,res)=>{
    let raw='';
    for await(const chunk of req)raw+=chunk;
    requests.push({path:req.url,body:JSON.parse(raw),auth:req.headers.authorization});
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',
      content:JSON.stringify({action:'finish',args:{text:requests.length===1?'Native PTY fixture reply.':'model attempted to echo '+key}})}}]}));
  });
  await new Promise((resolve,reject)=>{fixtureServer.once('error',reject);fixtureServer.listen(0,'127.0.0.1',resolve);});
  t.after(()=>{fixtureServer.closeAllConnections();return new Promise(resolve=>fixtureServer.close(resolve));});
  const port=fixtureServer.address().port;
  f.config({modelProviders:{'offline-a':{...localProvider('one',port),apiKey:key}}});
  const git=spawnSync('/usr/bin/git',['-C',f.inner,'init','-q'],{encoding:'utf8'});
  assert.equal(git.status,0,git.stderr);
  const declined=await f.interactiveAsync(f.inner,[['Continue?','no']]);
  assert.match(declined.stdout,new RegExp('127\\.0\\.0\\.1:'+port));
  assert.equal(requests.length,0);
  const run=await f.interactiveAsync(f.inner,[['Continue?','yes'],['你：','Native PTY fixture goal'],['Native PTY fixture reply.','Ask for another fixture response'],['Darwin [incomplete]','/exit']]);
  assert.match(run.stdout,/Darwin \[answered\]：Native PTY fixture reply/);
  assert.equal(requests.length,2);
  assert.equal(requests[0].auth,'Bearer '+key);
  assert.equal(requests[1].auth,'Bearer '+key);
  assert.ok(!JSON.stringify(requests.map(request=>request.body)).includes(key));
  assert.ok(!run.stdout.includes(key));
  const journal=join(f.stateDir,'agent-chat-v1');
  for(const id of readdirSync(journal))
    assert.ok(!readFileSync(join(journal,id,'session.json'),'utf8').includes(key));
  const logs=f.command(['agent','logs','--lines','40'],f.inner);
  assert.equal(logs.status,0,logs.stderr);
  assert.ok(!logs.stdout.includes(key));
  assert.match(logs.stdout,/model_format/);
  assert.equal(requests[0].path,'/v1/chat/completions');
  assert.equal(JSON.parse(requests[0].body.messages[1].content).goal,'Native PTY fixture goal');
});

function configureSlash(f){
  f.config({mcpServers:{'local-fixture':{url:'DO_NOT_SHOW_MCP_URL'}}});
  const result=spawnSync('/usr/bin/git',['-C',f.inner,'init','-q'],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  return join(f.stateDir,'agent-chat-v1');
}
test('real darwin handles local commands, rejects unsupported effort, and clears into a distinct empty session',requiresPty,t=>{
  const f=fixture(t),journal=configureSlash(f);
  const skills=join(f.home,'.darwin','skills','review');
  mkdirSync(skills,{recursive:true});
  writeFileSync(join(skills,'SKILL.md'),'Unique local preview.');
  const output=f.interactive(f.inner,[['Continue?','yes'],['你：','/help'],['你：','/skills'],
    ['你：','/skills show review'],['你：','/mcp'],['你：','/context'],['你：','/agents'],['你：','/effort high'],['你：','/not-a-command'],
    ['你：','/clear'],['你：','/status'],['你：','/logs 6'],['你：','/exit']]);
  assert.equal(output.status,0,output.stderr||output.stdout);
  assert.match(output.stdout,/plain text/);
  assert.match(output.stdout,/Unique local preview/);
  assert.match(output.stdout,/Declared: local-fixture/);
  assert.match(output.stdout,/MCP is not connected/);
  assert.match(output.stdout,/0 recent exchanges and 0 fork excerpts/);
  assert.match(output.stdout,/No subagent receipts/);
  assert.match(output.stdout,/does not support that effort level/);
  assert.match(output.stdout,/Unknown or invalid local command/);
  assert.match(output.stdout,/No task receipt yet/);
  assert.match(output.stdout,/"event":"log-read"/);
  assert.match(output.stdout,/"command":"\/logs"/);
  assert.doesNotMatch(output.stdout,/DO_NOT_SHOW_MCP_URL|fixture-slash-key/);
  const ids=readdirSync(journal);
  assert.equal(ids.length,2);
  for(const id of ids)assert.deepEqual(JSON.parse(readFileSync(join(journal,id,'session.json'))).turns,[]);
});

test('real darwin refuses model switch without consent, accepts explicitly, and fences mismatched resume',requiresPty,t=>{
  const f=fixture(t),journal=configureSlash(f);
  const output=f.interactive(f.inner,[['Continue?','yes'],['你：','/model'],['"offline-b/two"','model:offline-b/two'],
    ['[type yes]','no'],['你：','/model'],['"offline-b/two"','model:offline-b/two'],['[type yes]','yes'],['你：','/exit']],
    ['agent','chat','--project','inner','--config',f.configPath]);
  assert.equal(output.status,0,output.stderr||output.stdout);
  assert.match(output.stdout,/Model unchanged/);
  assert.match(output.stdout,/Selected "offline-b\/two"/);
  const rows=readdirSync(journal).map(id=>JSON.parse(readFileSync(join(journal,id,'session.json'))));
  assert.equal(rows.length,2);
  const switched=rows.find(row=>row.modelSelection.provider==='offline-b');
  assert.equal(switched.modelSelection.id,'two');
  const resume=f.interactive(f.inner,[['Continue?','yes']],['agent','chat','--project','inner','--resume',switched.id,'--config',f.configPath]);
  assert.equal(resume.status,1,resume.stdout);
  assert.match(resume.stdout,/未发送旧上下文/);
  assert.equal(existsSync(join(journal,switched.id,'writer.lock')),false);
  const original=rows.find(row=>row.modelSelection.provider==='offline-a');
  f.config({modelProviders:{...nativeModels.modelProviders,'offline-a':localProvider('one',2)}});
  const reroute=f.interactive(f.inner,[['Continue?','yes']],['agent','chat','--project','inner','--resume',original.id,'--config',f.configPath]);
  assert.equal(reroute.status,1,reroute.stdout);
  assert.match(reroute.stdout,/提供方地址与当前配置不一致.*未发送旧上下文/);
  assert.match(reroute.stdout,/127\.0\.0\.1:2/);
  assert.equal(existsSync(join(journal,original.id,'writer.lock')),false);
});

test('real darwin forks safe completed ordinary dialogue, with independent record and no approvals',requiresPty,async t=>{
  const f=fixture(t),journal=configureSlash(f);
  const inputs=['//src/main.mjs','/exit'];
  const source=await runDarwinChat({config:{root:f.inner,stateDir:f.stateDir},options:{project:'inner'},
    transport:{...describeDarwinModel(nativeModels),decide:async payload=>{
      assert.equal(payload.goal,'/src/main.mjs');
      return JSON.stringify({action:'finish',args:{text:'Ordinary fixture answer'}});
    }},signal:new AbortController().signal,io:{question:async()=>inputs.shift(),progress(){},answer(){}}});
  const output=f.interactive(f.inner,[['Continue?','yes'],['你：','/fork'],['你：','/exit']],
    ['agent','chat','--project','inner','--resume',source.id,'--config',f.configPath]);
  assert.equal(output.status,0,output.stderr||output.stdout);
  assert.match(output.stdout,/without prior receipts or permissions/);
  const ids=readdirSync(journal);
  assert.equal(ids.length,2);
  const child=JSON.parse(readFileSync(join(journal,ids.find(id=>id!==source.id),'session.json')));
  assert.deepEqual(child.forkContext,[{prompt:'/src/main.mjs',answer:'Ordinary fixture answer'}]);
  assert.deepEqual(child.turns,[]);
  assert.deepEqual(child.modelSelection,source.modelSelection);
  assert.equal(JSON.parse(readFileSync(join(journal,source.id,'session.json'))).turns.length,1);
  const resumed=f.interactive(f.inner,[['Continue?','yes'],['你：','/resume'],['Choose a session number','session:'+child.id],
    ['[type yes]','yes'],['你：','/context'],['你：','/exit']],
    ['agent','chat','--project','inner','--config',f.configPath]);
  assert.equal(resumed.status,0,resumed.stderr||resumed.stdout);
  assert.match(resumed.stdout,new RegExp('Darwin 会话 '+child.id));
  assert.match(resumed.stdout,/1 fork excerpts/);
  assert.doesNotMatch(resumed.stdout,/Ordinary fixture answer/);
});

// Exercise the real launcher dispatch without asserting native Finder behavior on
// Linux. The sole stub supplies the executable-path lookup that macOS provides.
test('bundle launcher keeps direct app startup separate from the PATH alias and preserves arguments',
  {skip:process.platform!=='linux'||!cc||!python},t=>{
    const dir=mkdtempSync(join(tmpdir(),'darwin-launcher-cli-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const mac=join(dir,'Contents','MacOS'), runtime=join(dir,'Contents','Resources','runtime'),
      include=join(dir,'include'), path=join(dir,'path');
    for(const p of [mac,runtime,join(include,'mach-o'),path])mkdirSync(p,{recursive:true});
    writeFileSync(join(include,'mach-o','dyld.h'),
      '#include <stdint.h>\nstatic int _NSGetExecutablePath(char *path, uint32_t *length) {\n'
      +'  ssize_t n = readlink("/proc/self/exe", path, *length-1);\n'
      +'  if (n < 0 || (uint32_t)n >= *length-1) return -1;\n  path[n] = 0; return 0;\n}\n');
    const app=join(mac,'darwin');
    const build=spawnSync(cc,['-include','unistd.h','-D_GNU_SOURCE','-I',include,'-Wall','-Wextra','-Werror',
      join(root,'scripts','app-launcher.c'),'-o',app],{encoding:'utf8',timeout:8000});
    assert.equal(build.status,0,build.stderr);
    writeFileSync(join(mac,'darwin-desktop'),'#!/bin/sh\nprintf "DESKTOP\\n"\n',{mode:0o700});
    writeFileSync(join(runtime,'node'),'#!/bin/sh\nprintf "CLI %s\\n" "$*"\n',{mode:0o700});
    symlinkSync(app,join(path,'darwin'));
    const env={...process.env,PATH:path+':'+process.env.PATH};
    const gui=spawnSync(app,[],{env,encoding:'utf8',timeout:5000});
    assert.equal(gui.status,0,gui.stderr);
    assert.equal(gui.stdout.trim(),'DESKTOP');
    const piped=spawnSync('darwin',[],{env,encoding:'utf8',input:'yes\n',timeout:5000});
    assert.equal(piped.status,0,piped.stderr);
    assert.match(piped.stdout,/^CLI .*bin\/darwin\.mjs\n$/);
    const terminal=spawnSync(python,['-I','-c',ptyCode,'--'],{env,encoding:'utf8',timeout:10000});
    assert.equal(terminal.status,0,terminal.stderr);
    assert.match(terminal.stdout,/^CLI .*bin\/darwin\.mjs/);
    const explicit=spawnSync(app,['status','--json'],{env,encoding:'utf8',timeout:5000});
    assert.equal(explicit.status,0,explicit.stderr);
    assert.match(explicit.stdout,/darwin\.mjs status --json\n$/);
  });
