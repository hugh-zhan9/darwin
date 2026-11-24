import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runDarwinChat } from '../src/darwin-chat.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const python=['/usr/bin/python3','/usr/local/bin/python3'].find(existsSync);
const cc=['/usr/bin/cc','/usr/bin/clang'].find(existsSync);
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
  const env={...process.env,HOME:home,PI_CODING_AGENT_DIR:profile,PATH:path+':'+process.env.PATH};
  function config(overrides={}) {
    writeFileSync(join(runtime,'config.json'),JSON.stringify({projects:{outer,inner},stateDir,piProvider:'fixture-local',piModel:'offline',...overrides}));
  }
  function command(args=[],cwd=elsewhere) {
    return spawnSync('darwin',args,{cwd,env,encoding:'utf8',input:'yes\n',timeout:8000});
  }
  function interactive(cwd,steps=[],args=[]) {
    return spawnSync(python,['-I','-c',ptyCode,...steps.flat(),'--',...args],{cwd,env,encoding:'utf8',timeout:10000});
  }
  return {outer,inner,elsewhere,stateDir,profile,config,command,interactive,configPath:join(runtime,'config.json')};
}

test('the actual darwin command keeps pipes and explicit options out of chat',t=>{
  const f=fixture(t);
  const bare=f.command(), help=f.command(['--help']), version=f.command(['--version']);
  assert.equal(bare.status,0,bare.stderr);
  assert.equal(bare.stdout,help.stdout);
  assert.match(bare.stdout,/用法：darwin/);
  assert.doesNotMatch(bare.stdout,/继续？/);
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
test('bare PATH command selects deepest configured cwd and asks before any provider or write',requiresPty,t=>{
  const f=fixture(t);f.config();
  const actual=f.interactive(f.inner,[['继续？','no']]);
  assert.equal(actual.status,0,actual.stderr);
  assert.match(actual.stdout,/Darwin · inner（只读；\/help 查看命令，\/exit 退出）/);
  assert.doesNotMatch(actual.stdout,/选择 Darwin 项目|Darwin 会话|应用此修改/);
  assert.equal(existsSync(join(f.stateDir,'agent-chat-v1')),false);
});

test('bare PATH command prompts when cwd does not identify one project',requiresPty,t=>{
  const f=fixture(t);f.config();
  const chosen=f.interactive(f.elsewhere,[['请输入项目编号','2'],['继续？','no']]);
  assert.equal(chosen.status,0,chosen.stderr);
  assert.match(chosen.stdout,/1\. inner/);
  assert.match(chosen.stdout,/2\. outer/);
  assert.match(chosen.stdout,/Darwin · outer（只读/);
});

test('bare PATH command gives setup guidance without claiming a model when setup is incomplete',requiresPty,t=>{
  const f=fixture(t);
  const missing=f.interactive(f.inner);
  assert.equal(missing.status,1,missing.stderr);
  assert.match(missing.stdout,/projects.*Git 项目绝对路径.*stateDir/);
  const logs=f.command(['agent','logs','--lines','4'],f.inner);
  assert.equal(logs.status,0,logs.stderr);
  assert.match(logs.stdout,/"event":"cli-error".*"phase":"config".*"errorCode":"config_error"/);
  assert.doesNotMatch(logs.stdout,/config\.json|Git 项目绝对路径/);
  f.config({piProvider:null,piModel:null});
  const fallback=f.interactive(f.inner,[['继续？','no']]);
  assert.equal(fallback.status,0,fallback.stderr);
  assert.match(fallback.stdout,/pi 默认模型/);
});

test('bare PATH command with isolated pi default reaches the actual prompt and quits cleanly',requiresPty,t=>{
  const f=fixture(t);
  f.config({piProvider:null,piModel:null});
  const init=spawnSync('/usr/bin/git',['-C',f.inner,'init','-q'],{encoding:'utf8'});
  assert.equal(init.status,0,init.stderr);
  writeFileSync(join(f.profile,'settings.json'),JSON.stringify({defaultProvider:'fixture',defaultModel:'local'}));
  writeFileSync(join(f.profile,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:'http://127.0.0.1:1',
    api:'anthropic-messages',apiKey:'fixture-only',models:[{id:'local',input:['text'],reasoning:false,contextWindow:64000,maxTokens:1024}]}}}));
  const run=f.interactive(f.inner,[['继续？','yes'],['你：','/quit']]);
  assert.equal(run.status,0,run.stderr);
  assert.match(run.stdout,/Darwin 会话 .*你：/s);
  assert.match(run.stdout,/\/quit/);
  assert.doesNotMatch(run.stdout,/检查失败|Darwin \[answered\]/);
  assert.equal(existsSync(join(f.stateDir,'agent-chat-v1')),true);
});


function configureSlash(f){
  f.config({piProvider:null,piModel:null,mcpServers:{'local-fixture':{url:'DO_NOT_SHOW_MCP_URL'}}});
  const result=spawnSync('/usr/bin/git',['-C',f.inner,'init','-q'],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  writeFileSync(join(f.profile,'settings.json'),JSON.stringify({defaultProvider:'offline-a',defaultModel:'one'}));
  const model=id=>({id,input:['text'],reasoning:false,contextWindow:64000,maxTokens:1024});
  const provider=id=>({baseUrl:'http://127.0.0.1:1',api:'anthropic-messages',apiKey:'fixture-slash-key',models:[model(id)]});
  writeFileSync(join(f.profile,'models.json'),JSON.stringify({providers:{'offline-a':provider('one'),'offline-b':provider('two')}}));
  return join(f.stateDir,'agent-chat-v1');
}
test('real darwin handles local commands, rejects unsupported effort, and clears into a distinct empty session',requiresPty,t=>{
  const f=fixture(t),journal=configureSlash(f);
  const skills=join(f.profile,'skills','review');
  mkdirSync(skills,{recursive:true});
  writeFileSync(join(skills,'SKILL.md'),'Unique local preview.');
  const output=f.interactive(f.inner,[['继续？','yes'],['你：','/help'],['你：','/skills'],
    ['你：','/skills show review'],['你：','/mcp'],['你：','/context'],['你：','/agents'],['你：','/effort high'],['你：','/not-a-command'],
    ['你：','/clear'],['你：','/status'],['你：','/logs 6'],['你：','/exit']]);
  assert.equal(output.status,0,output.stderr||output.stdout);
  assert.match(output.stdout,/普通文本/);
  assert.match(output.stdout,/Unique local preview/);
  assert.match(output.stdout,/声明 local-fixture/);
  assert.match(output.stdout,/未连接 MCP/);
  assert.match(output.stdout,/0 条近期对话和 0 条分支摘录/);
  assert.match(output.stdout,/没有子代理回执/);
  assert.match(output.stdout,/不支持请求的推理档位/);
  assert.match(output.stdout,/未知或格式错误的本机命令/);
  assert.match(output.stdout,/暂无目标回执/);
  assert.match(output.stdout,/"event":"log-read"/);
  assert.match(output.stdout,/"command":"\/logs"/);
  assert.doesNotMatch(output.stdout,/DO_NOT_SHOW_MCP_URL|fixture-slash-key/);
  const ids=readdirSync(journal);
  assert.equal(ids.length,2);
  for(const id of ids)assert.deepEqual(JSON.parse(readFileSync(join(journal,id,'session.json'))).turns,[]);
});

test('real darwin refuses model switch without consent, accepts explicitly, and fences mismatched resume',requiresPty,t=>{
  const f=fixture(t),journal=configureSlash(f);
  const output=f.interactive(f.inner,[['继续？','yes'],['你：','/model'],['"offline-b/two"','model:offline-b/two'],
    ['[输入 yes]','no'],['你：','/model'],['"offline-b/two"','model:offline-b/two'],['[输入 yes]','yes'],['你：','/exit']]);
  assert.equal(output.status,0,output.stderr||output.stdout);
  assert.match(output.stdout,/未切换模型/);
  assert.match(output.stdout,/已选择 "offline-b\/two"/);
  const rows=readdirSync(journal).map(id=>JSON.parse(readFileSync(join(journal,id,'session.json'))));
  assert.equal(rows.length,2);
  const switched=rows.find(row=>row.modelSelection.provider==='offline-b');
  assert.equal(switched.modelSelection.id,'two');
  const resume=f.interactive(f.inner,[['继续？','yes']],['agent','chat','--project','inner','--resume',switched.id,'--config',f.configPath]);
  assert.equal(resume.status,1,resume.stdout);
  assert.match(resume.stdout,/未发送旧上下文/);
  assert.equal(existsSync(join(journal,switched.id,'writer.lock')),false);
});

test('real darwin forks safe completed ordinary dialogue, with independent record and no approvals',requiresPty,async t=>{
  const f=fixture(t),journal=configureSlash(f);
  const inputs=['//src/main.mjs','/exit'];
  const source=await runDarwinChat({config:{root:f.inner,stateDir:f.stateDir},options:{project:'inner'},
    transport:{selection:{provider:'offline-a',id:'one'},decide:async payload=>{
      assert.equal(payload.goal,'/src/main.mjs');
      return JSON.stringify({action:'finish',args:{text:'Ordinary fixture answer'}});
    }},signal:new AbortController().signal,io:{question:async()=>inputs.shift(),progress(){},answer(){}}});
  const output=f.interactive(f.inner,[['继续？','yes'],['你：','/fork'],['你：','/exit']],
    ['agent','chat','--project','inner','--resume',source.id,'--config',f.configPath]);
  assert.equal(output.status,0,output.stderr||output.stdout);
  assert.match(output.stdout,/原回执与权限不继承/);
  const ids=readdirSync(journal);
  assert.equal(ids.length,2);
  const child=JSON.parse(readFileSync(join(journal,ids.find(id=>id!==source.id),'session.json')));
  assert.deepEqual(child.forkContext,[{prompt:'/src/main.mjs',answer:'Ordinary fixture answer'}]);
  assert.deepEqual(child.turns,[]);
  assert.deepEqual(child.modelSelection,source.modelSelection);
  assert.equal(JSON.parse(readFileSync(join(journal,source.id,'session.json'))).turns.length,1);
  const resumed=f.interactive(f.inner,[['继续？','yes'],['你：','/resume'],['选择会话编号','session:'+child.id],
    ['[输入 yes]','yes'],['你：','/context'],['你：','/exit']]);
  assert.equal(resumed.status,0,resumed.stderr||resumed.stdout);
  assert.match(resumed.stdout,new RegExp('Darwin 会话 '+child.id));
  assert.match(resumed.stdout,/1 条分支摘录/);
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
