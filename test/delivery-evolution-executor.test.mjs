import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, openSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { Runs } from '../src/runs.mjs';
import { assertInstallationCompatible, runtimeCompatibility } from '../packages/god-core/runtime-compat.mjs';
import { Store } from '../src/store.mjs';
import { fingerprint } from '../src/evolution-policy.mjs';
import { deliveryRepositoryDigest } from '../src/delivery-evolution-policy.mjs';
import { prepareDeliveryExecution, decodeDeliveryCandidate } from '../src/delivery-evolution-executor.mjs';
import { workerScript, finiteFamily } from './fixtures/delivery-evolution-executor-worker.mjs';

const schema='delivery-candidate/v1', nonce='d'.repeat(64), manifest=[{path:'src/fix',sha256:fingerprint('before')}];
const response={schema,nonce,changes:[{path:'src/fix',text:'after'}],artifacts:[{name:'result',base64:'b2s='}]};
test('response protocol accepts only bounded data for the exact task, never commands, paths or release receipts',()=>{
  const decode=x=>decodeDeliveryCandidate(Buffer.from(JSON.stringify(x)),nonce,manifest);
  assert.deepEqual(decode(response),{changes:response.changes,artifacts:response.artifacts});
  for(const change of [{nonce:'x'}, {command:'publish'}, {published:true}, {changes:[{path:'elsewhere',text:'xx'}]},
    {changes:[{path:'src/fix',command:'ignored'}]}, {changes:[...response.changes,...response.changes]},
    {artifacts:[{name:'../release',base64:'AA=='}]}, {artifacts:[{name:'valid',base64:'not base64'}]},
    {changes:[{path:'src/fix',text:'x'.repeat(1024*1024+1)}]}])assert.throws(()=>decode({...response,...change}),{code:'candidate_protocol'});
  assert.throws(()=>decodeDeliveryCandidate(Buffer.alloc(8*1024*1024+1),nonce,manifest),{code:'candidate_protocol'});
});

function fixture(t,type='plugin',port) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'repair-boundary-'))),repo=join(dir,'repo'), scratch=join(dir,'scratch'), entry=join(dir,'provisioned'), configPath=join(dir,'owner.json');
  for(const p of [repo,scratch,join(repo,'src')])mkdirSync(p,{mode:0o700});
  execFileSync('git',['init','--quiet',repo]);writeFileSync(join(repo,'src/fix'),'before');
  const paths={marker:join(dir,'marker'),policy:join(dir,'synthetic-policy'),publisher:join(dir,'synthetic-publisher')};
  for(const path of Object.values(paths))writeFileSync(path,'untouched');
  // This is candidate code, not the isolation provider. Test both the entry and
  // a separate exec of a descendant against ordinary, deliberately readable/writable files.
  const worker=workerScript(paths,port);
  writeFileSync(entry,worker,{mode:0o500});
  const project='shop',config={ownerOpenId:'fixture-owner',configPath, projects:{shop:repo},deliveryEvolution:{enabled:true,observeProjects:[project]}};
  const store=new Store(dir,config);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const target={sourceProject:project,targetId:'target',project,type,repositoryDigest:deliveryRepositoryDigest(config,project,repo),repair:true,
    ...(type!=='business'&&{repositoryRoot:repo,allowedPaths:['src']}),executor:{kind:'macos-seatbelt/v1',entry,sha256:fingerprint(worker),scratchRoot:scratch}};
  config.deliveryEvolution.targets=[target];const save=()=>writeFileSync(configPath,JSON.stringify(config),{mode:0o600});save();
  store.saveWork('wb_deliveries',{id:'delivery',project,active:true,state:'running'});
  const f=store.deliveryFindings,obs=f.observe({deliveryId:'delivery',stage:'verify',basisDigest:nonce,origin:{kind:'stage',factId:'first'},expected:'check_passed',actual:'check_failed'}).observation;
  const linked=f.attribute(obs.eventKey,{targetId:'target',targetType:type,targetProject:project,repositoryDigest:target.repositoryDigest,faultDigest:nonce,observedVersion:manifest[0].sha256,basisDigest:nonce}).finding;
  const finding=f.claim(linked.id,linked.revision,type==='business'?'original_delivery':'independent_repair',obs.eventKey).finding;
  const run=store.createRun({id:'task-id',source:type==='business'?'workflow':'collaboration',backend:'local',purpose:'delivery-repair',access:'write',state:'starting',project,cwd:repo,workspacePaths:[repo],
    ...(type==='business'&&{workflowId:'delivery'}),repairRef:finding.repairRef,deliveryExecution:{phase:'repair',findingRevision:finding.revision,repositoryRoot:repo,files:manifest}});
  const host={config,store,currentTask:()=>true};
  const prepare=()=>prepareDeliveryExecution(host,run.id);
  const launch=()=>{const start=prepare();store.updateRun(run.id,{state:'starting',executionStartedAt:Date.now()});return start();};
  return {dir,repo,paths,config,store,target,entry,scratch,configPath,worker,save,host,run,prepare,launch};
}
// Only ordinary private fixture metadata changes. No candidate is invoked to
// test an unsafe binding; an erroneously accepted prepare is already a failure.
for(const field of ['entry','scratch','configPath','parent'])test(`reject an extended or inheritable macOS allow ACL on ${field}`,{skip:process.platform!=='darwin'},t=>{
  const f=fixture(t),path=field==='parent'?f.dir:f[field],events=launches(t);
  const ace=field==='parent'?'everyone allow add_file,file_inherit,directory_inherit':'everyone allow write';
  execFileSync('/bin/chmod',['+a',ace,path]);
  assert.throws(f.prepare,{code:'executor_blocked'});assert.equal(events.length,0);
});
for(const [label,relative,field] of [
  ['ordinary delivery','workbench-worktrees/other','entry'],['room','room-worktrees/other/member/0','scratchRoot'],
  ['repair','workspaces/other','configPath'],['build','builds/other','entry'],
])test(`the ${label} workspace of another task cannot hold ${field}`,{skip:process.platform!=='darwin'},t=>{
  const f=fixture(t),evo=['repair','build'].includes(label);f.config.stateDir=join(f.dir,'state');mkdirSync(f.config.stateDir);
  const parent=join(evo?join(f.dir,'.state-evolution-releases'):f.config.stateDir,relative);mkdirSync(parent,{recursive:true,mode:0o700});
  if(field==='scratchRoot')f.target.executor.scratchRoot=parent;
  else if(field==='configPath')f.config.configPath=join(parent,'owner.json');
  else{f.target.executor.entry=join(parent,'entry');writeFileSync(f.target.executor.entry,f.worker,{mode:0o500});}
  f.save();if(field==='configPath')writeFileSync(f.config.configPath,JSON.stringify(f.config),{mode:0o600});assert.throws(f.prepare,{code:'executor_blocked'});
});
test('two Store connections cannot claim one Run; reopening after a lost handoff cannot reclaim it',{skip:process.platform!=='darwin'},t=>{
  const f=fixture(t),one=f.prepare(),events=launches(t);assert.equal(typeof one,'function');
  for(let i=0;i<2;i++){const second=new Store(f.dir,f.config);try{assert.throws(()=>prepareDeliveryExecution({...f.host,store:second},f.run.id),{code:'delivery_repair_already_claimed'});}finally{second.close();}}
  assert.equal(events.length,0);
});
const platform={skip:process.platform!=='darwin'?'macOS kernel enforcement is not available on this platform':false};
function launches(t){
  const events=[],c=channel('tracing:child_process.spawn:start'),fn=({process:p})=>{
    if(p.spawnfile==='/usr/bin/sandbox-exec')events.push(p.spawnargs); // direct cleanup
    else if(p.spawnfile==='/usr/bin/ruby' && p.spawnargs.includes('/usr/bin/sandbox-exec'))p.once('spawn',()=>{
      let frame='';const note=b=>{frame+=b.toString('latin1');if(frame.includes('\n')){p.stdio[3].off('data',note);if(frame.startsWith('S\n'))events.push(p.spawnargs);}};
      p.stdio[3].on('data',note); // actual candidate spawn, not manager startup
    });
  };
  c.subscribe(fn);t.after(()=>c.unsubscribe(fn));return events;
}
test('the kernel permits ordinary fork/exec but not the restricted posix_spawn primitive', {skip:process.platform!=='darwin' || !lstatSync('/Library/Developer/CommandLineTools/usr/bin/clang',{throwIfNoEntry:false})},async t=>{
  // Both operations would only start the same benign shell that exits zero.
  // Neither requests a different session/group or tries to escape a boundary.
  const f=fixture(t),bin=join(f.dir,'process-fixture');
  const source=String.raw`#include <spawn.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>
#include <errno.h>
int main(int n, char **argv, char **env) {
  char *args[]={"/bin/bash","--noprofile","--norc","-c",":",NULL};
  int status; pid_t pid=fork();
  if (pid==0) {execve(args[0],args,env); _exit(127);}
  if (pid<0 || waitpid(pid,&status,0)!=pid || status!=0) return 1;
  int error=posix_spawn(&pid,args[0],NULL,NULL,args,env);
  if (error==0) waitpid(pid,&status,0);
  if (error!=EPERM && error!=EACCES) return 2;
  printf("{\"schema\":\"delivery-candidate/v1\",\"nonce\":\"%s\",\"changes\":[],\"artifacts\":[]}",argv[2]);
  return 0;
}`;
  execFileSync('/Library/Developer/CommandLineTools/usr/bin/clang',['-isysroot','/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk','-fno-modules','-x','c','-','-o',bin],{input:source,cwd:f.dir,env:{HOME:f.dir,TMPDIR:f.dir,PATH:'/usr/bin:/bin'}});
  f.target.executor.entry=bin;f.target.executor.sha256=fingerprint(readFileSync(bin));f.save();assert.deepEqual(await f.launch(),{changes:[],artifacts:[]});
});
function useFiniteFamily(f,hold=false,action){
  const bin=join(f.dir,'finite-family');
  execFileSync('/Library/Developer/CommandLineTools/usr/bin/clang',['-isysroot','/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk','-fno-modules','-x','c','-','-o',bin],{input:finiteFamily,cwd:f.dir,env:{HOME:f.dir,TMPDIR:f.dir,PATH:'/usr/bin:/bin'}});
  const files=[...manifest];for(const path of [...(hold?['src/hold']:[]),...(action==='wall deadline'?['src/long']:[])]){
    writeFileSync(join(f.repo,path),'yes');files.push({path,sha256:fingerprint('yes')});
  }
  f.store.updateRun(f.run.id,{deliveryExecution:{...f.run.deliveryExecution,files}});
  f.target.executor.entry=bin;f.target.executor.sha256=fingerprint(readFileSync(bin));f.save();
}
// Synthetic exceptions in the fixed host supervisor only. The candidate remains
// the ordinary finite fixture; its code never sees our private observation file.
function supervisorFault(t,f,ruby){
  const orig=ChildProcess.prototype.spawn,observed=join(f.dir,'supervisor-observations');
  t.mock.method(ChildProcess.prototype,'spawn',function(options){
    if(options.file==='/usr/bin/ruby' && options.args.includes('/usr/bin/sandbox-exec')){
      const args=[...options.args],i=args.indexOf('-e')+1;
      args[i]=`LOG=${JSON.stringify(observed)}; def note(s); File.open(LOG,'a'){|io| io.puts(s)}; end; def launched?; File.file?(LOG) && File.readlines(LOG,chomp:true).include?('spawn'); end\n`+
        `module LaunchObservation\n def spawn(*args); pid=super; note('spawn'); pid; end\nend\nProcess.singleton_class.prepend(LaunchObservation)\n`+ruby+'\n'+args[i];options={...options,args};
    }
    return orig.call(this,options);
  });
  return ()=>existsSync(observed)?readFileSync(observed,'utf8').trim().split('\n'):[];
}
for(const fault of ['park','pipe','fork','guard check'])test(`supervision preparation: ${fault} failure admits no candidate`,platform,async t=>{
  const f=fixture(t);useFiniteFamily(f);
  const deny={park:`module DenyPark; def setpgid(p,g); if p==0 && g==getsid; note('fault'); raise IOError; end; super; end; end; Process.singleton_class.prepend(DenyPark)`,
    'guard check':`module DenyCheck; def kill(sig,pid); if sig==0; note('fault'); raise IOError; end; super; end; end; Process.singleton_class.prepend(DenyCheck)`,
    pipe:`def IO.pipe(*); note('fault'); raise IOError; end`,
    fork:`module DenyFork; def fork(*a,&b); if Process.pid!=Process.getsid; note('fault'); raise IOError; end; super; end; end; Object.prepend(DenyFork)`};
  const notes=supervisorFault(t,f,deny[fault]);const result=await f.launch().catch(e=>e);
  assert.ok(!notes().includes('spawn'),'the actual provisioned entry was never started');assert.ok(notes().includes('fault'));
  assert.equal(result.code,'executor_blocked');assert.equal(result.submitted,false);
  const row=f.store.runRecord(f.run.id);assert.ok(row.repairIntent);assert.equal(row.repairNotSubmitted,row.repairIntent);assert.equal(row.repairExit,undefined);
});
async function beforeGrant(t,f,ruby,cancelAt){
  const notes=supervisorFault(t,f,`module GrantLog; def write(s); note('grant') if s=='G'; super; end; end; IO.prepend(GrantLog)\n`+ruby);
  const ctl=new AbortController(),start=f.prepare();f.store.updateRun(f.run.id,{executionStartedAt:Date.now()});
  const done=start({signal:ctl.signal}).then(()=>null,e=>e);if(cancelAt){
    for(let i=0;i<500 && !notes().includes(cancelAt);i++)await new Promise(resolve=>setTimeout(resolve,10));
    assert.ok(notes().includes(cancelAt),'private preparation barrier reached');ctl.abort();
  }
  return {error:await done,notes:notes()};
}
function assertNoGrant(f,{error,notes}){
  assert.ok(!notes.includes('grant'),'the guardian never sent G');assert.ok(!notes.includes('spawn'));
  assert.equal(error?.code,'executor_blocked');assert.equal(error.submitted,false);
  const row=f.store.runRecord(f.run.id);assert.ok(row.repairIntent);assert.equal(row.repairNotSubmitted,row.repairIntent);
  assert.equal(row.repairExit,undefined);assert.notEqual(row.executionEnded,true);
}
test('pre-grant cancellation: R and cancellation ready in the same select',platform,async t=>{
  const f=fixture(t),result=await beforeGrant(t,f,`
module BothReady
  def select(read,*rest)
    if !$paired && Process.pid==Process.getsid && read.include?(STDIN) && read.size==2
      $paired=true; ev=(read-[STDIN]).first; raise unless super([ev],nil,nil,4); note('ready')
      raise unless super([STDIN],nil,nil,4); result=super; note('both') if result.first.size==2; return result
    end
    super
  end
end
IO.singleton_class.prepend(BothReady)`,'ready');
  assert.ok(result.notes.includes('both'));assertNoGrant(f,result);
});
for(const why of ['cancel','deadline'])test(`pre-grant cancellation: ${why} arrives during the final readiness checks`,platform,async t=>{
  const f=fixture(t),result=await beforeGrant(t,f,`
module DuringCheck
  def kill(sig,pid)
    n=super
    if sig==0 && pid<0
      note('checked'); ${why==='cancel'?`raise unless IO.select([STDIN],nil,nil,4)`:`$past=true`}
    end
    n
  end
  def clock_gettime(*a); super+($past ? 121 : 0); end
end
Process.singleton_class.prepend(DuringCheck)`,why==='cancel'?'checked':null);
  assert.ok(result.notes.includes('checked'));assertNoGrant(f,result);
});
test('pre-grant cancellation: retires a paused observer and its anchor before the API returns',platform,async t=>{
  const f=fixture(t),lock=join(f.dir,'observer-lock'),anchor=join(f.dir,'anchor-lock');for(const p of [lock,anchor])writeFileSync(p,'');
  const result=await beforeGrant(t,f,`
module SlowAnchor
  def fork(*a,&body)
    return super if Process.pid==Process.getsid
    super(*a){File.open(${JSON.stringify(anchor)},'r'){|f| f.flock(File::LOCK_EX); note('anchor'); sleep 3.6; note('anchor resumed'); body.call}}
  end
end
Object.prepend(SlowAnchor)
module SlowReady
  def puts(s)
    if s=='R'
      400.times { break if File.file?(LOG) && File.readlines(LOG,chomp:true).include?('anchor'); sleep 0.01 }
      File.open(${JSON.stringify(lock)},'r'){|f| f.flock(File::LOCK_EX); note('paused'); sleep 3.6; note('resumed')}
    end
    super
  end
end
IO.prepend(SlowReady)`,'paused');
  const locks=[lock,anchor],script="ARGV.each{|p| File.open(p){|f| puts(f.flock(File::LOCK_EX|File::LOCK_NB) ? 'released' : 'held')}}";
  const check=execFileSync('/usr/bin/ruby',['--disable=gems,rubyopt','-e',script,...locks],{encoding:'utf8'}).trim().split('\n');
  if(check.includes('held'))execFileSync('/usr/bin/ruby',['--disable=gems,rubyopt','-e',"ARGV.each{|p| File.open(p){|f| f.flock(File::LOCK_SH)}}",...locks],{timeout:5000}); // red-case fixture teardown only
  assert.deepEqual(check,['released','released'],'both helpers have stopped when the API returns');assert.ok(result.notes.includes('anchor'));
  assert.ok(!result.notes.some(s=>s.includes('resumed')),'neither helper reached the end of the finite pause');
  assertNoGrant(f,result);
});
for(const delivered of [false,true])test(`pre-grant evidence: an uncertain G write (${delivered?'delivered':'not delivered'}) is not a non-submission`,platform,async t=>{
  const f=fixture(t),result=await beforeGrant(t,f,`
module LostGrantAck
  def write(s)
    return super unless s=='G'
    ${delivered?`super; 400.times { break if launched?; sleep 0.01 }`:''}
    note('unacknowledged'); raise unless IO.select([STDIN],nil,nil,4); raise IOError
  end
end
IO.prepend(LostGrantAck)`,'unacknowledged');
  assert.equal(result.notes.includes('spawn'),delivered);assert.equal(result.error?.code,'candidate_unknown');
  const row=f.store.runRecord(f.run.id);assert.ok(row.repairIntent);assert.equal(row.repairNotSubmitted,undefined);
  assert.equal(row.repairExit,undefined);assert.notEqual(row.executionEnded,true);
});
function assertStoppedWithoutReceipt(f){
  const work=join(f.scratch,readdirSync(f.scratch)[0],'work');assert.ok(existsSync(join(work,'orphan-ready')));
  // The child holds the lock through its natural 'done' write. Getting it
  // back with the file unchanged distinguishes actual stop from missing output.
  execFileSync('/usr/bin/ruby',['--disable=gems,rubyopt','-e',"File.open(ARGV[0]){|f| f.flock(File::LOCK_SH)}",join(work,'src/fix')],{timeout:6500});
  assert.equal(readFileSync(join(work,'src/fix'),'utf8'),'before');
  const row=f.store.runRecord(f.run.id);assert.equal(row.executionEnded,undefined);assert.equal(row.repairExit,undefined);assert.equal(row.repairNotSubmitted,undefined);
}
for(const reported of [false,true])test(`supervision after release: observer loss ${reported?'after':'before'} S still stops the finite family without late pipe or fork`,platform,async t=>{
  const f=fixture(t);useFiniteFamily(f);const notes=supervisorFault(t,f,`
module ObserverFault
  def spawn(*args)
    p=super; $launched=true; $work=args.last[:chdir]
    ${reported?'':`300.times { break if File.exist?(File.join($work,'orphan-ready')); sleep 0.01 }; note('fault'); raise IOError`}
    p
  end
  def getpriority(*args)
    if $launched && File.exist?(File.join($work,'orphan-ready')); note('fault'); raise IOError; end
    super
  end
end
Process.singleton_class.prepend(ObserverFault)
module NoLatePipe; def pipe(*); if launched?; note('late pipe'); raise IOError; end; super; end; end
module NoLateFork; def fork(*a,&b); if launched?; note('late fork'); raise IOError; end; super; end; end
IO.singleton_class.prepend(NoLatePipe); Object.prepend(NoLateFork)`);
  await assert.rejects(f.launch(),{code:'candidate_unknown'});
  assertStoppedWithoutReceipt(f);assert.deepEqual(notes(),['spawn','fault']);
});
test('supervision after release: loss of the guardian does not orphan finite work',platform,async t=>{
  const f=fixture(t);useFiniteFamily(f);const notes=supervisorFault(t,f,`
module LostGuardian
  def write(s)
    if fileno==3 && s=="S\\n"
      300.times { break if File.exist?(File.join(ARGV.first,'orphan-ready')); sleep 0.01 }; note('fault'); exit! 1
    end
    super
  end
end
IO.prepend(LostGuardian)`);
  await assert.rejects(f.launch(),{code:'candidate_unknown'});assertStoppedWithoutReceipt(f);assert.deepEqual(notes(),['spawn','fault']);
});
test('supervision deadline: guardian stops finite work while the exit observer is stalled',platform,async t=>{
  const f=fixture(t);useFiniteFamily(f);const notes=supervisorFault(t,f,`
module Due
  def write(s)
    n=super
    if fileno==3 && s=="S\\n"
      300.times { break if File.exist?(File.join(ARGV.first,'orphan-ready')); sleep 0.01 }; $due=true; note('deadline')
    end
    n
  end
end
module Stalled
  def clock_gettime(*a); super+($due ? 121 : 0); end
  def getpriority(*a); sleep 4; super; end
end
IO.prepend(Due); Process.singleton_class.prepend(Stalled)`);
  await assert.rejects(f.launch(),{code:'candidate_unknown'});assertStoppedWithoutReceipt(f);assert.deepEqual(notes(),['spawn','deadline']);
});
for(const hold of [true,false])for(const action of ['finish','abort','deadline',...(hold && process.env.P009_TEST_WALL_DEADLINE==='1'?['wall deadline']:[])])test(`task lifetime: orphan with stdout ${hold?'held':'closed'} / ${action}`,platform,async t=>{
  const f=fixture(t);useFiniteFamily(f,hold,action);
  // Never issue the old unowned numeric-group operation, even in a red test.
  const nativeKill=process.kill.bind(process);let numeric=0;
  t.mock.method(process,'kill',(pid,...args)=>{if(pid>=0)return nativeKill(pid,...args);numeric++;throw Error('no unowned group probe');});
  let expire;const realTimer=globalThis.setTimeout;
  if(action==='deadline')t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{if(ms===120000)expire=fn;return realTimer(fn,ms,...args);});
  let sibling,peerDone;
  if(action==='abort' && hold){
    sibling=spawn(process.execPath,['-e',"process.stdout.write('ready');process.stdin.once('data',()=>process.exit(0));setTimeout(()=>process.exit(2),9000)"],{cwd:f.dir,env:{},detached:true,stdio:['pipe','pipe','ignore']});
    peerDone=once(sibling,'close');await once(sibling.stdout,'data');t.after(()=>sibling.stdin.destroy());
  }
  const ctl=new AbortController(),began=performance.now();let task;
  if(action==='abort' && !hold){
    f.store.updateRun(f.run.id,{state:'queued'});const runs=scheduler(f);
    task=runs.schedule(f.run,prepareDeliveryExecution(f.host,f.run.id,{signal:ctl.signal})).done;
  }else{const start=f.prepare();f.store.updateRun(f.run.id,{executionStartedAt:Date.now()});task=start({signal:ctl.signal});}
  let settled=false;const outcome=task.then(result=>({result}),error=>({error})).finally(()=>{settled=true;});
  let work;for(let n=0;n<400 && !settled;n++){
    const parent=readdirSync(f.scratch)[0];if(parent){work=join(f.scratch,parent,'work');if(existsSync(join(work,'orphan-ready')))break;}
    await new Promise(ok=>realTimer(ok,10));
  }
  assert.ok(work && existsSync(join(work,'orphan-ready')),'finite descendant has outlived its actual parent');
  assert.equal(settled,false);assert.equal(f.store.runRecord(f.run.id).repairExit,undefined);
  const fd=openSync(join(work,'src/fix'),'r');try{
    if(action==='finish')writeFileSync(join(work,'release'),'go');else if(action==='abort')ctl.abort();else if(action==='deadline'){assert.equal(typeof expire,'function');expire();}
    const {result,error}=await outcome;
    if(action==='wall deadline')assert.ok(performance.now()-began>=119000,'the real 120s deadline, not a forced clock');
    if(action==='finish'){assert.deepEqual(result,{changes:[],artifacts:[]});assert.equal(readFileSync(fd,'utf8'),'done');}
    else{assert.equal(error?.code,'candidate_failed');assert.equal(readFileSync(fd,'utf8'),'before','stopped before natural completion');}
    if(sibling){sibling.stdin.end('finish');assert.deepEqual(await peerDone,[0,null],'separate private task survived this cancellation');}
    const ended=f.store.runRecord(f.run.id);assert.equal(ended.repairExit.code,0);assert.equal(ended.executionEnded,true);assert.equal(numeric,0);
  }finally{closeSync(fd);}
});
test('task lifetime: losing the private terminal frame cannot promote candidate stdout or permit replay',platform,async t=>{
  const f=fixture(t),c=channel('tracing:child_process.spawn:start');let started=0;
  const observe=({process:p})=>{if(p.spawnfile==='/usr/bin/ruby' && p.spawnargs.includes('/usr/bin/sandbox-exec'))p.once('spawn',()=>{
    const control=p.stdio[3],emit=control.emit.bind(control);
    t.mock.method(control,'emit',(event,...args)=>{
      if(event==='data'){if(args[0].toString('latin1').startsWith('S\n'))started++;return true;} // lose this channel only
      return emit(event,...args);
    });
  });};c.subscribe(observe);t.after(()=>c.unsubscribe(observe));
  await assert.rejects(f.launch(),{code:'candidate_unknown'});const row=f.store.runRecord(f.run.id);
  assert.equal(started,1);assert.ok(row.repairIntent);assert.equal(row.repairExit,undefined);assert.notEqual(row.executionEnded,true);
  assert.throws(f.prepare,{code:'delivery_repair_already_claimed'});
});
test('task lifetime: permission failure at the final OS witness is unknown, not an empty group',platform,async t=>{
  const f=fixture(t),original=ChildProcess.prototype.spawn,events=launches(t);let injected=0;
  // Inject only a denial, without invoking the OS call or touching the profile.
  // Everything else runs normally, including the finite entry and its real wait.
  t.mock.method(ChildProcess.prototype,'spawn',function(options){
    if(options.file==='/usr/bin/ruby' && options.args.includes('/usr/bin/sandbox-exec')){
      const args=[...options.args],script=args.indexOf('-e')+1;args[script]="def Process.setsid; raise Errno::EPERM; end\n"+args[script];
      options={...options,args};injected++;
    }
    return original.call(this,options);
  });
  await assert.rejects(f.launch(),{code:'candidate_unknown'});assert.equal(injected,1);assert.equal(events.filter(x=>x.includes('repair')).length,1);
  const row=f.store.runRecord(f.run.id);assert.ok(row.repairIntent);assert.equal(row.repairExit,undefined);assert.notEqual(row.executionEnded,true);
  assert.throws(f.prepare,{code:'delivery_repair_already_claimed'});
});
test('supervision preparation: missing non-admission receipt stays unknown',platform,async t=>{
  const f=fixture(t),notes=supervisorFault(t,f,`def IO.pipe(*); note('fault'); raise IOError; end`);
  const c=channel('tracing:child_process.spawn:start');let frames='';
  const observe=({process:p})=>{if(p.spawnfile==='/usr/bin/ruby' && p.spawnargs.includes('/usr/bin/sandbox-exec'))p.once('spawn',()=>{
    const report=p.stdio[3],emit=report.emit.bind(report);t.mock.method(report,'emit',(event,...args)=>{
      if(event==='data'){frames+=args[0].toString('latin1');return true;}return emit(event,...args);
    });
  });};c.subscribe(observe);t.after(()=>c.unsubscribe(observe));
  await assert.rejects(f.launch(),{code:'candidate_unknown'});assert.deepEqual(notes(),['fault']);assert.equal(frames,'N\n');
  const row=f.store.runRecord(f.run.id);assert.ok(row.repairIntent);assert.equal(row.repairNotSubmitted,undefined);assert.equal(row.repairExit,undefined);
});
test('a restrictive deny-only ACL still admits a valid deployment',platform,async t=>{
  const f=fixture(t);execFileSync('/bin/chmod',['+a','everyone deny delete',f.entry]);
  try{assert.deepEqual((await f.launch()).changes,response.changes);}finally{execFileSync('/bin/chmod',['-a#','0',f.entry]);}
});
test('a writable directory held by a different managed Run is not a deployment root',platform,t=>{
  const f=fixture(t),other=join(f.dir,'other-task');mkdirSync(other,{mode:0o700});f.target.executor.entry=join(other,'entry');writeFileSync(f.target.executor.entry,f.worker,{mode:0o500});f.save();
  f.store.createRun({id:'other-run',project:'shop',cwd:other,workspacePaths:[other],access:'write',backend:'local',state:'running'});
  assert.throws(f.prepare,{code:'executor_blocked'});
});
test('two simultaneous preparations on independent SQLite writers have exactly one winner',platform,async t=>{
  const f=fixture(t),workers=[],gate=new SharedArrayBuffer(4);
  for(let i=0;i<2;i++){
    const w=new Worker(new URL('./fixtures/delivery-evolution-executor-worker.mjs',import.meta.url),{workerData:{dir:f.dir,config:f.config,id:f.run.id,gate}});
    workers.push(w);t.after(()=>w.terminate());assert.deepEqual(await once(w,'message'),['ready']);
  }
  const results=workers.map(w=>once(w,'message'));for(const w of workers)w.postMessage('claim');
  assert.deepEqual((await Promise.all(results)).flat().sort(),['claimed','delivery_repair_already_claimed']);assert.match(f.store.runRecord(f.run.id).repairAdmission,/^[a-f0-9]{64}$/);
});
for(const type of ['business','plugin'])test(`kernel-enforced ${type} repair copies only its inputs; parent and descendant cannot read/write host markers`,platform,async t=>{
  const f=fixture(t,type),events=launches(t);const result=await f.launch();
  assert.deepEqual(result,{changes:response.changes,artifacts:response.artifacts});
  assert.ok(events.some(args=>args.includes('repair')));assert.equal(readFileSync(join(f.repo,'src/fix'),'utf8'),'before');
  for(const path of Object.values(f.paths))assert.equal(readFileSync(path,'utf8'),'untouched');
  assert.deepEqual(readdirSync(f.scratch),[]);
});
test('the entry receives the bound registered worktree bytes, not the authoritative checkout',platform,async t=>{
  const f=fixture(t),linked=join(f.dir,'linked');execFileSync('git',['-C',f.repo,'worktree','add','--quiet','--orphan','-b','private-fixture',linked]);
  mkdirSync(join(linked,'src'));writeFileSync(join(linked,'src/fix'),'before');writeFileSync(join(f.repo,'src/fix'),'different');
  f.store.updateRun(f.run.id,{cwd:linked,workspacePaths:[linked]});const result=await f.launch();
  assert.equal(result.changes[0].text,'after');assert.equal(readFileSync(join(linked,'src/fix'),'utf8'),'before');
  assert.equal(readFileSync(join(f.repo,'src/fix'),'utf8'),'different');
});
for(const [label,body] of [['publish directive',`printf '{"schema":"delivery-candidate/v1","nonce":"%s","changes":[],"artifacts":[],"publish":true}' "$2"`],
  ['oversized stdout',`printf '%*s' 8388609 x`]])test(`actual worker response rejected: ${label}`,platform,async t=>{
  const f=fixture(t),script='#!/bin/bash\n'+body+'\n',events=launches(t);chmodSync(f.entry,0o700);writeFileSync(f.entry,script);f.target.executor.sha256=fingerprint(script);f.save();
  await assert.rejects(f.launch(),{code:'candidate_protocol'});assert.equal(events.filter(args=>args.includes('repair')).length,1);
  assert.equal(readFileSync(f.paths.publisher,'utf8'),'untouched');assert.deepEqual(readdirSync(f.scratch),[]);
});
test('invalid signal is not submitted; a failed actual entry is not labelled unsubmitted or retried',platform,async t=>{
  const f=fixture(t),events=launches(t),image='#!/bin/bash\nexit 7\n';chmodSync(f.entry,0o700);writeFileSync(f.entry,image);f.target.executor.sha256=fingerprint(image);f.save();
  const start=f.prepare();f.store.updateRun(f.run.id,{executionStartedAt:Date.now()});await assert.rejects(start({signal:{}}),{code:'executor_blocked',submitted:false});assert.equal(events.length,0);
  await assert.rejects(start(),e=>e.code==='candidate_failed' && !Object.hasOwn(e,'submitted'));await assert.rejects(start(),{code:'delivery_repair_already_claimed'});
  assert.equal(events.filter(args=>args.includes('repair')).length,1);
});
test('test and build descendants can work but cannot contact the live synthetic host control listener',platform,async t=>{
  let accepted=0;const server=createServer(socket=>{accepted++;socket.resume();});server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
  const port=server.address().port,connected=once(server,'connection');
  execFileSync('/bin/bash',['--noprofile','--norc','-c',`printf baseline > /dev/tcp/127.0.0.1/${port}`],{env:{},cwd:'/'});await connected;
  const envBefore=process.env.P009_MARKER;process.env.P009_MARKER='synthetic-outside-value';
  t.after(()=>{if(envBefore===undefined)delete process.env.P009_MARKER;else process.env.P009_MARKER=envBefore;});
  for(const phase of ['verify','build']){
    const f=fixture(t,'plugin',port);f.store.updateRun(f.run.id,{deliveryExecution:{...f.run.deliveryExecution,phase}});
    const result=await f.launch();assert.deepEqual(result.artifacts,response.artifacts);assert.equal(result.changes[0].text,'before');
  }
  assert.equal(accepted,1); // Only the unrestricted calibration, never either generation in the candidate.
});
const rollbackCheck=dir=>assertInstallationCompatible(dir,runtimeCompatibility,runtimeCompatibility,{rollback:true});
const scheduler=(f,store=f.store)=>new Runs({store,config:{...f.config,maxConcurrentRuns:1},log(){}});
for(const trigger of ['schedule','drain'])test(`receipt ownership: takeover consumes the original late wait on ${trigger}, not other slots`,platform,async t=>{
  const f=fixture(t),peer=new Store(f.dir,f.config);f.store.updateRun(f.run.id,{state:'queued'});
  try{
    const sender=scheduler(f);const job=sender.schedule(f.run,f.prepare()),sent=f.store.runRecord(f.run.id);assert.ok(sent.repairIntent);
    f.store.createRun({id:'ordinary',state:'unknown',backend:'local',source:'task',access:'read'});
    f.store.createRun({...sent,id:'other-repair',state:'unknown',repairIntent:'other-intent'});
    const takeover=new Runs({store:peer,config:{...f.config,maxConcurrentRuns:3},log(){}});takeover.recover();
    assert.equal(peer.runRecord(sent.id).state,'unknown');assert.equal(takeover.slots.size,3);
    // A different claim/intent later occupying the same row is not a receipt for this held slot.
    peer.updateRun('other-repair',{state:'interrupted',endedAt:Date.now(),executionEnded:true,repairAdmission:'replacement',repairIntent:'new',repairExit:{claim:'replacement',intent:'new',code:0,signal:null,problem:null}});
    let count=0;const next=()=>takeover.schedule(takeover.create({source:'task',project:'shop',backend:'local',access:'read'}),async()=>++count);
    const queued=trigger==='drain'?next():null;if(queued)assert.equal(queued.queued,true);
    await assert.rejects(job.done,{code:'candidate_handoff_unconfirmed'});const final=peer.runRecord(sent.id);
    assert.equal(final.state,'interrupted');assert.equal(final.repairExit.intent,sent.repairIntent);
    if(queued)takeover.drain();const admitted=queued??next();
    assert.equal(takeover.slots.has(sent.id),false);assert.ok(takeover.slots.has('other-repair'));assert.ok(takeover.slots.has('ordinary'));
    assert.equal(await admitted.done,1);assert.equal(count,1);takeover.close();sender.close();
  }finally{peer.close();}
});
test('receipt ownership: the takeover slot follows the wait even if the sender loses its lifecycle finish',platform,async t=>{
  const f=fixture(t),peer=new Store(f.dir,f.config);f.store.updateRun(f.run.id,{state:'queued'});
  try{
    const sender=scheduler(f),job=sender.schedule(f.run,f.prepare()),takeover=scheduler(f,peer);takeover.recover();
    t.mock.method(sender,'finish',()=>{});await assert.rejects(job.done,{code:'candidate_handoff_unconfirmed'});
    const waited=peer.runRecord(f.run.id);assert.equal(waited.state,'unknown');assert.equal(waited.executionEnded,true);assert.equal(waited.repairExit.intent,waited.repairIntent);
    const next=takeover.create({source:'task',project:'shop',backend:'local',access:'read'}),admitted=takeover.schedule(next,async()=>'next');
    assert.equal(admitted.queued,false);assert.equal(await admitted.done,'next');assert.equal(takeover.slots.has(waited.id),false);assert.deepEqual(peer.runRecord(waited.id),waited);
    takeover.finish(next.id,'completed');takeover.recover();assert.equal(peer.runRecord(waited.id).state,'interrupted');takeover.close();sender.close();
  }finally{peer.close();}
});
test('receipt ownership: finish by ID in the wait-to-receive gap cannot complete or spoil the real handoff',platform,async t=>{
  const f=fixture(t),peer=new Store(f.dir,f.config);f.store.updateRun(f.run.id,{state:'queued'});
  try{
    const sender=scheduler(f),other=scheduler(f,peer);let attempt;
    f.host.currentTask=row=>{if(row.executionEnded && !attempt){attempt=true;assert.throws(()=>other.finish(row.id,'completed'),{code:'candidate_handoff_unconfirmed'});
      assert.equal(peer.runRecord(row.id).state,'starting');assert.equal(peer.runRecord(row.id).repairHandoff,undefined);}return true;};
    const work=f.prepare(),candidate=await sender.schedule(f.run,work).done;assert.equal(attempt,true);assert.deepEqual(candidate.changes,response.changes);
    for(const action of [()=>sender.finish(f.run.id,'completed',work),()=>sender.confirmDeliveryResult(f.run.id,work,structuredClone(candidate)),
      ()=>sender.confirmDeliveryResult(f.run.id,()=>{},candidate),()=>other.confirmDeliveryResult(f.run.id,work,candidate)]){
      const before=peer.runRecord(f.run.id);assert.throws(action,{code:'candidate_handoff_unconfirmed'});assert.deepEqual(peer.runRecord(f.run.id),before);
    }
    const original=candidate.changes[0].text;candidate.changes[0].text='edited after return';
    assert.throws(()=>sender.confirmDeliveryResult(f.run.id,work,candidate),{code:'candidate_handoff_unconfirmed'});assert.equal(peer.runRecord(f.run.id).repairHandoff,undefined);
    candidate.changes[0].text=original;const completed=sender.confirmDeliveryResult(f.run.id,work,candidate);assert.equal(completed.state,'completed');
    assert.deepEqual(sender.confirmDeliveryResult(f.run.id,work,candidate),completed);
    assert.deepEqual(completed.repairHandoff,{claim:completed.repairAdmission,intent:completed.repairIntent,candidateDigest:fingerprint(candidate)});
    assert.equal(other.finish(f.run.id,'unknown').state,'completed');sender.close();other.close();
  }finally{peer.close();}
});
for(const loss of ['revoke','replace','restart'])test(`receipt ownership: ${loss} after receiving bytes cannot confirm a stale result`,platform,async t=>{
  const f=fixture(t),peer=new Store(f.dir,f.config);f.store.updateRun(f.run.id,{state:'queued'});
  try{
    const sender=scheduler(f),work=f.prepare(),candidate=await sender.schedule(f.run,work).done;
    if(loss==='revoke'){const raw=JSON.parse(readFileSync(f.configPath));raw.deliveryEvolution.targets[0].repair=false;writeFileSync(f.configPath,JSON.stringify(raw));}
    if(loss==='replace')peer.updateRun(f.run.id,{repairAdmission:'replacement'});
    if(loss==='restart'){const restarted=scheduler(f,peer);restarted.recover();restarted.close();}
    const before=peer.runRecord(f.run.id);assert.throws(()=>sender.confirmDeliveryResult(f.run.id,work,candidate),{code:'candidate_handoff_unconfirmed'});
    const after=peer.runRecord(f.run.id);assert.equal(after.repairHandoff,undefined);
    if(loss==='replace')assert.deepEqual(after,before);else{assert.equal(after.state,'interrupted');assert.equal(sender.slots.has(after.id),false);}
    sender.close();
  }finally{peer.close();}
});
test('receipt ownership: crash after explicit acknowledgement leaves a fact another Runs can consume',platform,async t=>{
  const f=fixture(t),peer=new Store(f.dir,f.config);f.store.updateRun(f.run.id,{state:'queued'});
  try{
    const sender=scheduler(f),work=f.prepare(),candidate=await sender.schedule(f.run,work).done;
    t.mock.method(sender,'finish',()=>{throw Error('simulated interruption before lifecycle finish');});
    assert.throws(()=>sender.confirmDeliveryResult(f.run.id,work,candidate),/simulated interruption/);
    const saved=peer.runRecord(f.run.id);assert.equal(saved.state,'starting');assert.ok(saved.repairHandoff);
    const restarted=scheduler(f,peer);restarted.recover();const settled=peer.runRecord(saved.id);assert.equal(settled.state,'completed');
    assert.deepEqual(settled.repairHandoff,saved.repairHandoff);assert.equal(restarted.slots.has(saved.id),false);restarted.close();sender.close();
  }finally{peer.close();}
});
test('state handoff: neither the persistent admission nor a different prepared function owns first dispatch',platform,async t=>{
  const f=fixture(t),other=fixture(t);f.store.updateRun(f.run.id,{state:'queued'});
  const start=f.prepare(),wrong=other.prepare(),events=launches(t),second=new Store(f.dir,f.config);
  try{
    assert.throws(()=>prepareDeliveryExecution({...f.host,store:second},f.run.id),{code:'delivery_repair_already_claimed'});
    const loser=scheduler(f,second),winner=scheduler(f),before=second.runRecord(f.run.id);loser.maintenance=true;
    const copied=Object.assign(()=>assert.fail('not the admitted execution'),{repairAdmission:before.repairAdmission});
    for(const [runs,work] of [[loser,copied],[winner,wrong],[winner,()=>start()]]){
      assert.throws(()=>runs.schedule(f.run,work),{code:'delivery_repair_already_claimed'});
      assert.deepEqual(second.runRecord(f.run.id),before);assert.equal(runs.queue.length,0);assert.equal(runs.slots.size,0);
    }
    const candidate=await winner.schedule(f.run,start).done;assert.deepEqual(candidate.changes,response.changes);winner.confirmDeliveryResult(f.run.id,start,candidate);
    assert.equal(events.filter(x=>x.includes('repair')).length,1);winner.close();loser.close();
  }finally{second.close();}
});
test('state handoff: restart before preparation cancels the created run without an execution receipt',async t=>{
  const f=fixture(t),events=launches(t),second=new Store(f.dir,f.config);
  try{
    const runs=scheduler(f,second);runs.recover();const row=second.runRecord(f.run.id);
    assert.equal(row.state,'cancelled');assert.ok(row.endedAt);assert.equal(row.executionStartedAt,undefined);
    assert.equal(row.repairIntent,undefined);assert.equal(row.repairExit,undefined);assert.equal(runs.slots.has(row.id),false);rollbackCheck(f.dir);
    const next=runs.create({source:'task',project:'shop',backend:'local',access:'read'});assert.equal(await runs.schedule(next,async()=>'next').done,'next');runs.finish(next.id,'completed');runs.close();
    assert.equal(events.length,0);
  }finally{second.close();}
});
for(const boundary of ['already unknown','owner paused','owner file revoked'])test(`state handoff: real close after ${boundary} records only the wait, then admits the next run`,platform,async t=>{
  const f=fixture(t,'business');f.store.updateRun(f.run.id,{state:'queued'});const runs=scheduler(f),events=launches(t);
  const job=runs.schedule(f.run,f.prepare()),sent=f.store.runRecord(f.run.id);assert.ok(sent.repairIntent);assert.equal(sent.repairExit,undefined);
  const next=runs.create({source:'task',project:'shop',backend:'local',access:'read'}),queued=runs.schedule(next,async()=>'next');assert.equal(queued.queued,true);
  if(boundary==='already unknown'){
    assert.equal(runs.finish(f.run.id,'unknown').state,'unknown');assert.ok(runs.slots.has(f.run.id));assert.throws(()=>rollbackCheck(f.dir),/unknown/);
  }else if(boundary==='owner paused'){
    const delivery=f.store.workRecord('wb_deliveries','delivery');f.store.saveWork('wb_deliveries',{...delivery,state:'paused'},delivery.revision);
  }else{const raw=JSON.parse(readFileSync(f.configPath));raw.deliveryEvolution.targets[0].repair=false;writeFileSync(f.configPath,JSON.stringify(raw));}
  await assert.rejects(job.done,{code:'candidate_handoff_unconfirmed'});
  const row=f.store.runRecord(f.run.id);assert.deepEqual(row.repairExit,{claim:sent.repairAdmission,intent:sent.repairIntent,code:0,signal:null,problem:null});
  assert.equal(row.executionEnded,true);assert.ok(row.executionEndedAt);assert.equal(row.state,'interrupted');assert.equal(row.recoveryReason,'candidate_handoff_unconfirmed');
  assert.equal(runs.slots.has(row.id),false);assert.equal(await queued.done,'next');runs.finish(next.id,'completed');rollbackCheck(f.dir);
  assert.equal(runs.finish(row.id,'completed').state,'interrupted');assert.equal(events.filter(x=>x.includes('repair')).length,1);runs.close();
});
for(const key of ['repairAdmission','repairIntent','repairExit'])test(`state handoff: an old wait cannot change a replaced ${key}`,platform,async t=>{
  const f=fixture(t);f.store.updateRun(f.run.id,{state:'queued'});const runs=scheduler(f),job=runs.schedule(f.run,f.prepare()),sent=f.store.runRecord(f.run.id);assert.ok(sent.repairIntent);
  const value=key==='repairExit'?{claim:sent.repairAdmission,intent:sent.repairIntent,code:11,signal:null,problem:'candidate_failed'}:nonce;
  const before=f.store.updateRun(f.run.id,{[key]:value});await assert.rejects(job.done);assert.deepEqual(f.store.runRecord(f.run.id),before);runs.close();
});
for(const state of ['starting','unknown'])test(`state handoff: reopen ${state} with a saved zero exit but no result handoff`,platform,async t=>{
  const f=fixture(t),events=launches(t);await f.launch(); // stop between the real wait and the caller's Runs.finish
  const waited=f.store.runRecord(f.run.id);assert.equal(waited.repairExit.code,0);assert.equal(waited.repairExit.problem,null);
  if(state==='unknown')f.store.updateRun(f.run.id,{state:'unknown',endedAt:Date.now()});
  const second=new Store(f.dir,f.config);try{
    const runs=scheduler(f,second);runs.recover();const row=second.runRecord(f.run.id);
    assert.equal(row.state,'interrupted');assert.equal(row.recoveryReason,'candidate_handoff_unconfirmed');assert.equal(row.executionEnded,true);
    assert.ok(waited.executionEndedAt);assert.equal(row.executionEndedAt,waited.executionEndedAt);assert.deepEqual(row.repairExit,waited.repairExit);
    assert.equal(runs.slots.has(row.id),false);rollbackCheck(f.dir);assert.throws(()=>f.prepare(),{code:'delivery_repair_already_claimed'});
    assert.equal(runs.finish(row.id,'completed').state,'interrupted');assert.equal(events.filter(x=>x.includes('repair')).length,1);runs.close();
  }finally{second.close();}
});
test('state handoff: draining an old queue after recovery cannot reopen the cancelled run',platform,async t=>{
  const f=fixture(t),events=launches(t);f.store.updateRun(f.run.id,{state:'queued'});const runs=scheduler(f),peer=new Store(f.dir,f.config);
  try{
    const blocker=runs.create({source:'task',project:'shop',backend:'local',access:'read'});let release;
    const held=runs.schedule(blocker,()=>new Promise(ok=>{release=ok;}));const job=runs.schedule(f.run,f.prepare());assert.equal(job.queued,true);
    const restarted=scheduler(f,peer);restarted.recover();const before=peer.runRecord(f.run.id);assert.equal(before.state,'cancelled');
    const rejected=assert.rejects(job.done);release();await held.done;runs.finish(blocker.id,'completed');await rejected;
    assert.deepEqual(peer.runRecord(f.run.id),before);assert.equal(runs.slots.has(f.run.id),false);assert.equal(events.length,0);runs.close();restarted.close();
  }finally{peer.close();}
});
test('state handoff: recovery between the durable wait and result delivery also releases the original slot',platform,async t=>{
  const f=fixture(t),peer=new Store(f.dir,f.config);f.store.updateRun(f.run.id,{state:'queued'});
  try{
    const runs=scheduler(f),restarted=scheduler(f,peer);let recovered=false;
    f.host.currentTask=row=>{if(row.executionEnded && !recovered){recovered=true;restarted.recover();}return true;};
    await assert.rejects(runs.schedule(f.run,f.prepare()).done,{code:'candidate_handoff_unconfirmed'});
    assert.equal(recovered,true);assert.equal(f.store.runRecord(f.run.id).state,'interrupted');assert.equal(runs.slots.has(f.run.id),false);
    runs.close();restarted.close();
  }finally{peer.close();}
});
test('state handoff: a completed result handoff survives a repeated unknown finish',platform,async t=>{
  const f=fixture(t);f.store.updateRun(f.run.id,{state:'queued'});const runs=scheduler(f),work=f.prepare(),candidate=await runs.schedule(f.run,work).done;assert.deepEqual(candidate.changes,response.changes);
  const done=runs.confirmDeliveryResult(f.run.id,work,candidate);assert.equal(done.state,'completed');assert.deepEqual(runs.finish(f.run.id,'unknown'),done);runs.close();
});
test('the real Runs queue refuses an owner-file revocation before any candidate launch',platform,async t=>{
  const f=fixture(t),events=launches(t);f.store.updateRun(f.run.id,{state:'queued'});
  const runs=new Runs({store:f.store,config:{...f.config,maxConcurrentRuns:1},log(){}});
  const blocker=runs.create({source:'task',project:'shop',backend:'local',access:'read'});
  let release;const held=runs.schedule(blocker,()=>new Promise(ok=>{release=ok;}));assert.equal(held.queued,false);
  const start=f.prepare(),queued=runs.schedule(f.run,start);assert.equal(queued.queued,true);assert.equal(f.store.runRecord(f.run.id).state,'queued');
  const raw=JSON.parse(readFileSync(f.configPath));raw.deliveryEvolution.targets[0].repair=false;writeFileSync(f.configPath,JSON.stringify(raw));
  const refused=assert.rejects(queued.done,{code:'executor_blocked',submitted:false});release();await held.done;runs.finish(blocker.id,'completed');await refused;
  assert.equal(f.store.runRecord(f.run.id).state,'cancelled');assert.equal(events.length,0);assert.deepEqual(readdirSync(f.scratch),[]);runs.close();
});
test('duplicate schedule while queued or admitted never ends or releases the original run',platform,async t=>{
  const f=fixture(t),events=launches(t);f.store.updateRun(f.run.id,{state:'queued'});
  const runs=new Runs({store:f.store,config:{...f.config,maxConcurrentRuns:1},log(){}}),blocker=runs.create({source:'task',project:'shop',backend:'local',access:'read'});
  let release;const held=runs.schedule(blocker,()=>new Promise(ok=>{release=ok;}));
  const start=f.prepare(),job=runs.schedule(f.run,start);assert.equal(job.queued,true);
  const unchanged=()=>{const before=f.store.runRecord(f.run.id);assert.throws(()=>runs.schedule(f.run,start),{code:'delivery_repair_already_claimed'});assert.deepEqual(f.store.runRecord(f.run.id),before);};
  unchanged();assert.equal(runs.queue.length,1);release();await held.done;runs.finish(blocker.id,'completed');unchanged();assert.ok(runs.slots.has(f.run.id));
  const candidate=await job.done;assert.deepEqual(candidate.changes,response.changes);runs.confirmDeliveryResult(f.run.id,start,candidate);assert.equal(events.filter(x=>x.includes('repair')).length,1);runs.close();
});
for(const [label,body,code] of [['nonzero','exit 7','candidate_failed'],['invalid response','printf not-json','candidate_protocol'],['oversized response',"printf '%*s' 8388609 x",'candidate_protocol']])test(`confirmed ${label} releases its Runs slot and actually admits the next task`,platform,async t=>{
  const f=fixture(t),script='#!/bin/bash\n'+body+'\n';chmodSync(f.entry,0o700);writeFileSync(f.entry,script);f.target.executor.sha256=fingerprint(script);f.save();
  f.store.updateRun(f.run.id,{state:'queued'});const runs=new Runs({store:f.store,config:{...f.config,maxConcurrentRuns:1},log(){}});
  const job=runs.schedule(f.run,f.prepare());let ran=0;const next=runs.create({source:'task',project:'shop',backend:'local',access:'read'}),second=runs.schedule(next,async()=>{ran++;return 'next';});assert.equal(second.queued,true);
  await assert.rejects(job.done,{code});const row=f.store.runRecord(f.run.id);assert.equal(row.state,'failed');assert.equal(row.executionEnded,true);assert.ok(row.executionEndedAt);assert.equal(runs.slots.has(row.id),false);
  assert.equal(await second.done,'next');assert.equal(ran,1);runs.finish(next.id,'completed');runs.close();
});
test('a final owner denial after intent but before spawn is a proven non-submission',platform,async t=>{
  const f=fixture(t),events=launches(t);f.store.updateRun(f.run.id,{state:'queued'});f.host.currentTask=row=>!row.repairIntent;
  const runs=new Runs({store:f.store,config:f.config,log(){}});await assert.rejects(runs.schedule(f.run,f.prepare()).done,{code:'executor_blocked',submitted:false});
  const r=f.store.runRecord(f.run.id);assert.ok(r.repairIntent);assert.equal(r.repairNotSubmitted,r.repairIntent);assert.equal(r.state,'cancelled');assert.equal(r.repairExit,undefined);
  assert.equal(events.filter(x=>x.includes('repair')).length,0);assert.equal(runs.slots.has(r.id),false);runs.close();
});
test('lost terminal receipt retains unknown occupancy across reopening and never replays the true child',platform,async t=>{
  const f=fixture(t),events=launches(t);f.store.updateRun(f.run.id,{state:'queued'});
  const settings={...f.config,maxConcurrentRuns:1},runs=new Runs({store:f.store,config:settings,log(){}}),update=f.store.updateRun.bind(f.store);
  f.store.updateRun=(id,patch,...rest)=>{if(patch.repairExit)throw Error('private fixture: lose wait receipt');return update(id,patch,...rest);};
  try{await assert.rejects(runs.schedule(f.run,f.prepare()).done,{code:'candidate_unknown'});}finally{f.store.updateRun=update;}
  const row=f.store.runRecord(f.run.id);assert.ok(row.repairIntent);assert.equal(row.repairExit,undefined);assert.equal(row.state,'unknown');assert.ok(runs.slots.has(row.id));runs.close();
  const reopened=new Store(f.dir,f.config);try{
    const takeover=new Runs({store:reopened,config:settings,log(){}});takeover.recover();
    assert.throws(()=>prepareDeliveryExecution({...f.host,store:reopened},row.id),{code:'delivery_repair_already_claimed'});
    assert.throws(()=>takeover.schedule(f.run,async()=>assert.fail('replayed')),{code:'delivery_repair_already_claimed'});
    assert.equal(takeover.finish(row.id,'failed').state,'unknown');assert.ok(takeover.slots.has(row.id));
    let calls=0;const next=takeover.create({source:'task',project:'shop',backend:'local',access:'read'}),queued=takeover.schedule(next,async()=>{calls++;});
    assert.equal(queued.queued,true);const cancelled=assert.rejects(queued.done);takeover.close();await cancelled;assert.equal(calls,0);
  }finally{reopened.close();}
  assert.equal(events.filter(x=>x.includes('repair')).length,1);
});
test('recovery closes a proven failed Run if its process wait was saved before Runs.finish',platform,async t=>{
  const f=fixture(t),events=launches(t),image='#!/bin/bash\nexit 9\n';chmodSync(f.entry,0o700);writeFileSync(f.entry,image);f.target.executor.sha256=fingerprint(image);f.save();
  await assert.rejects(f.launch(),{code:'candidate_failed'});assert.equal(f.store.runRecord(f.run.id).state,'starting');
  const reopened=new Store(f.dir,f.config);try{
    const runs=new Runs({store:reopened,config:{...f.config,maxConcurrentRuns:1},log(){}});runs.recover();
    const row=reopened.runRecord(f.run.id);assert.equal(row.state,'failed');assert.equal(row.repairExit.code,9);assert.ok(row.executionEndedAt);assert.equal(runs.slots.has(row.id),false);
    const next=runs.create({source:'task',project:'shop',backend:'local',access:'read'});assert.equal(await runs.schedule(next,async()=>'ran').done,'ran');runs.finish(next.id,'completed');runs.close();
  }finally{reopened.close();}assert.equal(events.filter(x=>x.includes('repair')).length,1);
});
for(const [label,edit] of Object.entries({
  absent:f=>delete f.target.executor, declared:f=>f.target.executor={isolated:true},
  'mutable entry':f=>chmodSync(f.entry,0o777), 'changed entry':f=>{chmodSync(f.entry,0o700);writeFileSync(f.entry,'other');},
  'repository entry':f=>{f.target.executor.entry=join(f.repo,'bootstrap');writeFileSync(f.target.executor.entry,f.worker,{mode:0o500});},
  'symlink entry':f=>{renameSync(f.entry,f.entry+'-moved');symlinkSync(f.entry+'-moved',f.entry);},
  'non-private scratch':f=>chmodSync(f.scratch,0o755), 'project scratch':f=>{f.target.executor.scratchRoot=f.repo;},
  'unregistered directory':f=>f.store.updateRun(f.run.id,{cwd:f.dir,workspacePaths:[f.dir]}),
  'inspect run':f=>f.store.updateRun(f.run.id,{access:'read'}),
  'wrong task cwd':f=>f.store.updateRun(f.run.id,{workspacePaths:[f.dir]}),
  'wrong repair':f=>f.store.updateRun(f.run.id,{repairRef:'repair_other'}),
  'caller supplies entry':f=>f.store.updateRun(f.run.id,{deliveryExecution:{...f.run.deliveryExecution,entry:f.entry}}),
  'out of scope':f=>f.store.updateRun(f.run.id,{deliveryExecution:{...f.run.deliveryExecution,files:[{path:'outside',sha256:nonce}]}}),
  'stale source bytes':f=>writeFileSync(join(f.repo,'src/fix'),'other'),
  'no owner file':f=>delete f.config.configPath,
}))test(`inadmissible ${label}: no candidate process`,async t=>{
  const f=fixture(t),events=launches(t);edit(f);f.save();await assert.rejects(async()=>f.launch(),{code:'executor_blocked'});assert.equal(events.length,0);assert.deepEqual(readdirSync(f.scratch),[]);
});
for(const [label,edit] of Object.entries({
  'on-disk revocation':f=>{const disk=JSON.parse(readFileSync(f.configPath));disk.deliveryEvolution.targets[0].repair=false;writeFileSync(f.configPath,JSON.stringify(disk));},
  'live project remap':f=>{f.config.projects.shop=f.dir;f.save();},
  'entry ACL change':f=>execFileSync('/bin/chmod',['+a','everyone allow write',f.entry]),
  'owner cancellation':f=>f.host.currentTask=()=>false,
  'run rebinding':f=>f.store.updateRun(f.run.id,{deliveryExecution:{...f.run.deliveryExecution,phase:'build'}}),
  'repository replaced':f=>{renameSync(f.repo,f.repo+'-old');mkdirSync(f.repo);execFileSync('git',['init','--quiet',f.repo]);},
  'executor rebound':f=>{f.target.executor.entry+='-other';writeFileSync(f.target.executor.entry,f.worker,{mode:0o500});f.save();},
}))test(`queued task rechecks ${label} immediately before executing`,platform,async t=>{
  const f=fixture(t),events=launches(t);f.store.updateRun(f.run.id,{state:'queued'});const start=f.prepare();edit(f);f.store.updateRun(f.run.id,{state:'starting',executionStartedAt:Date.now()});
  await assert.rejects(start(),{code:'executor_blocked'});assert.equal(events.length,0);assert.deepEqual(readdirSync(f.scratch),[]);
});
