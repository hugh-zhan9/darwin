import { constants, chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, rmdirSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fingerprint, within } from './evolution-policy.mjs';
import { attributionPolicyCurrent, deliveryExecutionPolicy } from './delivery-evolution-policy.mjs';
import { evolutionBuilds, evolutionWorkspaces } from './evolution-release.mjs';

const MB=1024*1024, MAX_WIRE=8*MB, LAUNCHER='/usr/bin/sandbox-exec';
const fail=code=>Object.assign(new Error({executor_blocked:'无法核实本次隔离修复的绑定或授权，未启动候选。',candidate_protocol:'候选数据不符合有界返回协议。',candidate_failed:'隔离执行失败，未取得候选。',candidate_unknown:'未核实隔离执行终态，保留运行占用。',candidate_handoff_unconfirmed:'隔离执行已结束，候选未交接。',delivery_repair_already_claimed:'本次修复运行已被认领，不重复派发。'}[code]),{code,...(code==='executor_blocked' && {submitted:false,status:'cancelled'})});
const need=ok=>{if(!ok)throw fail('executor_blocked');};
const exact=(o,keys)=>o && typeof o==='object' && !Array.isArray(o) && Object.keys(o).length===keys.length && keys.every(k=>Object.hasOwn(o,k));
const hash=v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v);
const decode=b=>new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(b);

// Inbound bytes are never an argv, a filename to open, a release instruction or
// proof that a test passed. The host review/commit owners must validate changes.
export function decodeDeliveryCandidate(bytes,nonce,files) {
  const valid=ok=>{if(!ok)throw fail('candidate_protocol');};
  try {
    valid(Buffer.isBuffer(bytes) && bytes.length<=MAX_WIRE);
    const r=JSON.parse(decode(bytes));
    valid(exact(r,['schema','nonce','changes','artifacts']) && r.schema==='delivery-candidate/v1' && hash(nonce) && r.nonce===nonce &&
      Array.isArray(r.changes) && r.changes.length<=files.length && Array.isArray(r.artifacts) && r.artifacts.length<=16);
    const permitted=new Set(files.map(f=>f.path)), names=new Set();
    for(const c of r.changes)valid(exact(c,['path','text']) && permitted.delete(c.path) &&
      (c.text===null || typeof c.text==='string' && c.text.isWellFormed() && !c.text.includes('\0') && Buffer.byteLength(c.text)<=MB));
    for(const a of r.artifacts){
      valid(exact(a,['name','base64']) && typeof a.name==='string' && /^[a-zA-Z0-9_-]{1,96}$/.test(a.name) && !names.has(a.name) &&
        typeof a.base64==='string' && a.base64.length<=4*MB && Buffer.from(a.base64,'base64').toString('base64')===a.base64);
      names.add(a.name);
    }
    return {changes:r.changes,artifacts:r.artifacts};
  } catch {throw fail('candidate_protocol');}
}

// No profile, mount, system binary, environment or control connection is
// supplied by the job. The OS enters this deny-by-default profile BEFORE exec;
// a launcher/OS that cannot enforce it never executes the staged entry.
const bootstrap=`(version 1)(deny default)
(allow file-read* (literal "/"))
(allow file-read* file-map-executable (literal "/usr/lib/dyld")
  (subpath "/System/Library/dyld") (subpath "/System/Cryptexes/OS/System/Library/dyld")
  (subpath "/System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld"))`;
const referenceProfile=bootstrap+`
(allow process-fork)
; Keep fork/exec descendants in the launcher group. posix_spawn has flags to
; select a new group/session, so it cannot be used as an alternate launch path.
(deny syscall-unix (syscall-number SYS_setpgid SYS_setsid SYS_posix_spawn))
(allow file-read* file-map-executable process-exec (literal "/bin/bash") (literal (param "ENTRY")))
(allow file-read* (subpath (param "WORK")))
`;
const candidateProfile=referenceProfile+'\n(allow file-map-executable process-exec (subpath (param "WORK")))';
const writableCandidateProfile=candidateProfile+'\n(allow file-write* (subpath (param "WORK")))';
// Never traverse a candidate-created tree with an unrestricted host walker,
// even during cleanup. Leftovers on failure remain private, never reused.
const cleanupProfile=bootstrap+`
(allow file-read* file-map-executable process-exec (literal "/bin/rm"))
(allow file-read* file-write* (subpath (param "WORK")))`;
const key=s=>[String(s.dev),String(s.ino),String(s.birthtimeNs)];
const stat=p=>lstatSync(p,{bigint:true});
function canonical(p){need(typeof p==='string' && isAbsolute(p) && realpathSync.native(p)===p);return stat(p);}
// A mode bit (or the absence of '+' in ls output) is not an ACL read. Query
// Darwin's native extended ACL on an open, no-symlink metadata fd. Only an
// absent ACL on that fd or a valid deny-only ACL is accepted. No account name
// resolution, candidate input program, shell, gems or filesystem enumeration.
const aclReader=`$LOAD_PATH.select! { |p| p.start_with?('/System/Library/Frameworks/Ruby.framework/') }
require 'fiddle/import'
module ACL
  extend Fiddle::Importer
  dlload '/usr/lib/libSystem.B.dylib'
  extern 'void *acl_get_fd_np(int, int)'
  extern 'int acl_valid(void *)'
  extern 'int acl_get_entry(void *, int, void *)'
  extern 'int acl_get_tag_type(void *, void *)'
  extern 'int acl_free(void *)'
end
ARGV.each_slice(3) do |path,dev,ino|
  File.open(path,0x20008000) do |fd| # O_NOFOLLOW_ANY | O_EVTONLY
    s=fd.stat; exit 1 unless s.dev.to_s==dev && s.ino.to_s==ino
    acl=ACL.acl_get_fd_np(fd.fileno,256); err=Fiddle.last_error # ACL_TYPE_EXTENDED
    if acl.null?
      exit 1 unless err==Errno::ENOENT::Errno # valid fd, no extended ACL
      next
    end
    exit 1 unless ACL.acl_valid(acl)==0
    entry=Fiddle::Pointer.malloc(Fiddle::SIZEOF_VOIDP); tag=Fiddle::Pointer.malloc(Fiddle::SIZEOF_INT)
    index=0
    while ACL.acl_get_entry(acl,index,entry)==0
      exit 1 unless ACL.acl_get_tag_type(entry.ptr,tag)==0 && tag[0,Fiddle::SIZEOF_INT].unpack1('i!')==2 # ACL_EXTENDED_DENY
      index=-1 # ACL_NEXT_ENTRY
    end
    exit 1 unless index==-1 && Fiddle.last_error==Errno::EINVAL::Errno
    ACL.acl_free(acl)
  end
end
print 'acl-checked'`;
function verifyACLs(paths){
  const args=[...paths].flatMap(([p,s])=>[p,String(s.dev),String(s.ino)]);
  const res=spawnSync('/usr/bin/ruby',['--disable=gems,rubyopt','-e',aclReader,'--',...args],{cwd:'/',env:{},timeout:4000,maxBuffer:4096,encoding:'utf8'});
  need(!res.error && res.status===0 && res.stdout==='acl-checked');
}
function protectedPath(paths,p,{system=false,dir=false}={}) {
  let s=canonical(p);const uid=BigInt(process.getuid()),initial=s;
  for(let path=p;;path=dirname(path)){
    if(path!==p)s=stat(path);paths.set(path,s);
    need((s.uid===0n || !system && s.uid===uid) && (path===p && !dir?s.isFile() && (system || s.nlink===1n):s.isDirectory()));
    // A root-owned sticky temp parent protects a private, owner-owned child.
    need(!(s.mode&0o022n) || path!==p && s.uid===0n && (s.mode&0o1000n));
    if(path==='/')break;
  }
  return initial;
}
function fileBytes(p,limit,expected) {
  const s=canonical(p);need(s.isFile() && s.nlink===1n && s.size<=BigInt(limit));
  const fd=openSync(p,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const same=t=>s.dev===t.dev && s.ino===t.ino && s.ctimeNs===t.ctimeNs && s.size===t.size && t.nlink===1n;
    need(same(fstatSync(fd,{bigint:true})));
    const buf=Buffer.alloc(Number(s.size)+1);need(readSync(fd,buf,0,buf.length,0)===Number(s.size));
    const bytes=buf.subarray(0,Number(s.size));need(same(canonical(p)) && (expected===undefined || fingerprint(bytes)===expected));return bytes;
  }finally{closeSync(fd);}
}
function disjoint(a,b){return !within(a,b) && !within(b,a);}
function resolvedRoot(p){
  if(lstatSync(p,{throwIfNoEntry:false}))return realpathSync.native(p);
  return join(resolvedRoot(dirname(p)),basename(p));
}
function deployOutsideWorkspaces(host,cwd,bindings){
  const {config,store}=host,roots=[...Object.values(config.projects),cwd];
  for(const stateDir of new Set([store.dir,config.stateDir??store.dir])){
    roots.push(join(stateDir,'workbench-worktrees'),join(stateDir,'room-worktrees'),evolutionWorkspaces({stateDir}),evolutionBuilds({stateDir}));
  }
  // Also check nonstandard working directories already held by a managed Run.
  // These are host ledger identities, never a traversal of project source.
  for(const r of store.runRecords())if((r.state==='unknown' || !r.executionEnded && !r.endedAt) && !['read','inspect'].includes(r.access)){
    if(r.cwd)roots.push(r.cwd);if(Array.isArray(r.workspacePaths))roots.push(...r.workspacePaths);
  }
  for(const path of new Set(roots)){need(typeof path==='string' && isAbsolute(path));const root=resolvedRoot(path);need(bindings.every(p=>disjoint(root,p)));}
  // A registered Git worktree may live outside every standard state/project
  // directory (including an idle worktree with no Run). Check only ancestors.
  for(const p of bindings)for(let dir=stat(p).isDirectory()?p:dirname(p);;dir=dirname(dir)){
    need(!lstatSync(join(dir,'.git'),{throwIfNoEntry:false}));if(dir==='/')break;
  }
}
function liveTask(host,id,launch) {
  const {store}=host,r=store.runRecord(id),task=r?.deliveryExecution;
  need(process.platform==='darwin' && process.getuid()>0 && !store.db.isTransaction && r?.id===id && !r.external && !r.endedAt &&
    (launch==='handoff'?r.executionEnded===true:!r.executionEnded) &&
    r.backend==='local' && r.access==='write' && store.canExecuteRun(r) && r.purpose==='delivery-repair' && (launch?r.state==='starting' && Number.isSafeInteger(r.executionStartedAt) && r.executionStartedAt>0:!r.executionStartedAt && ['starting','queued'].includes(r.state)) &&
    typeof r.repairRef==='string' && /^repair_[a-f0-9-]{36}$/.test(r.repairRef) && exact(task,task?.phase==='review'?['phase','findingRevision','repositoryRoot','files','snapshotId']:['phase','findingRevision','repositoryRoot','files']) &&
    (['repair','verify','build'].includes(task.phase) || task.phase==='review' && hash(task.snapshotId) && task.files?.length===1) && r.workspacePaths?.length===1 && r.cwd===r.workspacePaths[0]);
  const f=store.deliveryFindings.finding(r.repairRef.slice(7)), o=f?.claimEventKey && store.deliveryFindings.observation(f.claimEventKey);
  need(f?.repairRef===r.repairRef && f.revision===task.findingRevision && ['original_delivery','independent_repair'].includes(f.owner) &&
    ['claimed','committed'].includes(f.progress) && r.project===f.targetProject && o?.findingId===f.id && o.project===f.claimSourceProject && o.deliveryId===f.claimDeliveryId &&
    store.workRecord('wb_deliveries',o.deliveryId)?.project===o.project);
  if(f.targetType==='business'){
    const d=r.workflowId && store.workRecord('wb_deliveries',r.workflowId);
    need(r.source==='workflow' && d?.project===r.project && d.active && !d.stopRequested && !['paused','pausing'].includes(d.state) &&
      (f.owner==='original_delivery'?d.id===f.claimDeliveryId:d.id!==f.claimDeliveryId && d.repairRef===f.repairRef));
  }else need(r.source==='collaboration' && f.owner==='independent_repair');
  // The workflow/tool owner must still admit this exact active step and its
  // evidence. Its callback is NOT trusted to select or attest an OS boundary.
  need(typeof host.currentTask==='function' && host.currentTask(r,f)===true);
  return {r,task,f,o};
}
function deployment(host,f,repositoryRoot,cwd,paths,phase,staged,formalBuilder) {
  const {config}=host;
  need(process.platform==='darwin' && process.getuid()>0 && !host.store.db.isTransaction);
  const cp=config.configPath,metadata=new Map();protectedPath(metadata,cp);
  const target=config.deliveryEvolution?.targets?.find(t=>t?.sourceProject===f.claimSourceProject && t.targetId===f.targetId);
  const ex=formalBuilder??(phase==='review'?target?.reviewer:target?.executor);
  need(exact(ex,['kind','entry','sha256','scratchRoot']) && ex.kind==='macos-seatbelt/v1' && hash(ex.sha256));
  const {entry,scratchRoot}=ex;
  const image=protectedPath(metadata,entry),scratch=protectedPath(metadata,scratchRoot,{dir:true});
  need(disjoint(cp,scratchRoot) && disjoint(entry,scratchRoot) && cp!==entry);
  deployOutsideWorkspaces(host,cwd,[cp,entry,scratchRoot]);
  need(image.size>0n && image.size<=128n*BigInt(MB) && scratch.uid===BigInt(process.getuid()) && !(scratch.mode&0o077n));
  for(const p of [LAUNCHER,'/bin/bash','/bin/rm','/usr/bin/ruby'])protectedPath(metadata,p,{system:true});
  if(staged){
    // Inheritance is effective on the new objects, not just their provisioned parent.
    for(const [p,dir] of staged)protectedPath(metadata,p,{dir});
  }
  verifyACLs(metadata);
  const policy=deliveryExecutionPolicy(config,f,repositoryRoot,cwd,paths,phase);
  need(formalBuilder ? phase==='build' && f.targetType!=='business' && policy===target?.executor && !!policy : policy===ex);
  return {cp,ex,image,scratch};
}
const deploymentProblem=phase=>Object.assign(fail('executor_blocked'),{toolBlockReason:phase==='review'?'tool_reviewer_unavailable':'tool_executor_unavailable'});
function toolRole(host,f,root,cwd,paths,phase,{staged,verifyImage,pinned,formalBuilder}={}){
  try{
    const info=deployment(host,f,root,cwd,paths,phase,staged,formalBuilder),{ex,image,scratch}=info;
    const identity=fingerprint([ex,key(image),key(scratch)]);
    need(!pinned || identity===pinned);
    if(verifyImage){
      fileBytes(ex.entry,128*MB,ex.sha256);
      const now=canonical(ex.entry);need(fingerprint(key(now))===fingerprint(key(image)) && now.ctimeNs===image.ctimeNs);
    }
    return {...info,identity};
  }catch{throw deploymentProblem(phase);}
}
function binding(host,id,launch,staged,pinned) {
  const {config}=host,{r,task,f,o}=liveTask(host,id,launch);
  const {repositoryRoot,files,phase}=task;
  need(Array.isArray(files) && files.length>0 && files.length<=128 && files.every(x=>exact(x,['path','sha256']) && typeof x.path==='string' && (x.sha256===null || hash(x.sha256))));
  const paths=files.map(x=>x.path);need(new Set(paths.map(p=>p.toLowerCase())).size===paths.length);
  const tool=f.targetType!=='business', firstTool=tool&&phase==='repair'&&!!r.toolRepair;
  const both=tool&&(firstTool||!!pinned), verifyImage=!launch || !!staged || launch==='handoff';
  const role=phase==='review'?'reviewer':'executor', peer=role==='reviewer'?'executor':'reviewer';
  const {cp,ex,image,scratch,identity}=tool?toolRole(host,f,repositoryRoot,r.cwd,paths,phase,{
    staged,verifyImage:verifyImage&&(both||phase==='review'),pinned:pinned?.[role],
  }):deployment(host,f,repositoryRoot,r.cwd,paths,phase,staged);
  const other=both?toolRole(host,f,repositoryRoot,r.cwd,paths,peer==='reviewer'?'review':'repair',{verifyImage,pinned:pinned?.[peer]}):null;
  const toolDeployments=other?{[role]:identity,[peer]:other.identity}:null;
  const projects=[f.claimSourceProject,f.targetProject];
  const seal=fingerprint([id,r.repairRef,r.workflowId??null,r.collaborationId??null,r.attemptId??null,r.project,r.cwd,task,f.claimEventKey,f.repairPolicyDigest,
    cp,ex,key(image),key(scratch),key(canonical(repositoryRoot)),key(canonical(r.cwd)),...projects.map(p=>key(stat(realpathSync.native(config.projects[p])))),...(toolDeployments?[toolDeployments]:[])]);
  // Git/path checks above may take time. Check the persisted owner and the
  // actual owner file again *after* them, with no yield before the spawn.
  if(launch){
    const now=liveTask(host,id,launch);
    need(fingerprint(r)===fingerprint(now.r) && fingerprint(f)===fingerprint(now.f) && attributionPolicyCurrent(config,projects));
  }
  return {r,task,o,f,ex,seal,toolDeployments};
}
// The detached guardian never reaps its direct child until it is finished
// signalling. That child's PID reserves the task PGID, including on unexpected
// death. No saved Run PID, group enumeration or other task is a signal target.
const superviseTask=`session=Process.pid
exit! 1 unless Process.getsid==session && Process.getpgrp==session
receipt=IO.new(3,'w'); receipt.sync=true
clock=-> {Process.clock_gettime(Process::CLOCK_MONOTONIC)}; deadline=clock.call+120
owner=nil; admitted=false; started=false; stopping=false; witnessing=false; proved=false; eof=false; signal_attempted=false
stop_group=lambda do
  begin
    Process.kill('KILL',-owner)
  rescue Errno::ESRCH,Errno::EPERM
    # Neither result proves an empty group. Keep waiting for the independent
    # kernel witness; do not retry this operation or count it as termination.
  end
  signal_attempted=true
end
begin
  events,send_event=IO.pipe; gate,grant=IO.pipe; retired,alive=IO.pipe
  owner=fork do
    events.close; grant.close; retired.close; receipt.close; STDIN.close
    me=Process.pid; attempted=false
    begin
      Process.setpgid(0,me); raise unless Process.getpgrp==me && Process.getsid==session
      # Keep the group present while its owner parks BEFORE any candidate code.
      # Closing hold (also on owner death) releases this short-lived anchor.
      pin,hold=IO.pipe
      anchor=fork do
        hold.close; send_event.close; gate.close; STDOUT.close
        pin.read(1); exit! 0
      end
      pin.close; Process.setpgid(0,session)
      raise unless Process.getpgrp==session && Process.getpgid(anchor)==me && Process.getsid(anchor)==session
      send_event.puts('R'); raise unless gate.read(1)=='G'
      alive.close; work=ARGV.shift; attempted=true
      child=Process.spawn({'HOME'=>work,'TMPDIR'=>work,'PATH'=>'/bin','LC_ALL'=>'C'},*ARGV,
        pgroup:me,chdir:work,in:File::NULL,out:STDOUT,err:File::NULL,close_others:true,unsetenv_others:true)
      send_event.puts('S'); hold.close; Process.waitpid(anchor); STDOUT.close
      waited=nil; orphan_stop=false
      loop do
        waited ||= Process.waitpid2(child,Process::WNOHANG)
        if waited
          begin
            Process.getpriority(Process::PRIO_PGRP,me)
          rescue Errno::ESRCH
            # ESRCH is only a hint. setsid succeeds only after the old group
            # is empty. The main child's wait is a separate necessary fact.
            # Serialize the fresh session with normal group signalling: once
            # setsid succeeds, -me would designate the observer itself.
            send_event.puts('W'); raise unless gate.read(1)=='W' && Process.setsid==me
            status=waited.last; sig=status.termsig && 'SIG'+Signal.list.key(status.termsig)
            send_event.puts("E #{status.exitstatus || '-'} #{sig || '-'}"); exit! 0
          end
        end
        if !orphan_stop && Process.ppid!=session
          Process.kill('KILL',-me); orphan_stop=true; deadline=clock.call+2
        end
        raise if orphan_stop && clock.call>=deadline
        sleep 0.02
      end
    rescue StandardError
      unless attempted
        send_event.puts('N'); exit! 0
      end
      # The guardian may itself have disappeared during spawn, before S or
      # its first liveness check. Our own still-live PID is also a safe target.
      if Process.ppid!=session && !orphan_stop
        begin; Process.kill('KILL',-me); rescue Errno::ESRCH; end
      end
      exit! 1 # closes the guardian channel, never a terminal receipt
    end
  end
  send_event.close; gate.close; alive.close; STDOUT.close
  terminal=nil
  loop do
    remaining=deadline-clock.call
    ready=remaining>0 && IO.select(stopping ? [events] : [events,STDIN],nil,nil,remaining)
    break if !admitted && (!ready || ready[0].include?(STDIN))
    if !ready || !ready[0].include?(events)
      break if stopping
      break unless started # retire the only spawner before touching its group
      if witnessing
        # Allow an already-issued witness one ordinary poll to return its
        # receipt, never past the original cutoff. A stall goes to hard stop.
        stopping=true; deadline=[deadline,clock.call+0.02].min; next
      end
      stop_group.call; stopping=true; deadline=clock.call+2; next
    end
    case line=events.gets
    when "R\\n"
      next if stopping
      raise if admitted || Process.getpgid(owner)!=session || Process.getsid(owner)!=session
      # An actual, live member pins this group. Check this guardian's signal
      # permission while admission is still closed, not at cancellation time.
      raise unless Process.kill(0,owner)==1 && Process.kill(0,-owner)==1
      # R is readiness, not permission. Cancellation or expiry may also have
      # arrived during these checks. From the write attempt on, G is uncertain.
      break if IO.select([STDIN],nil,nil,0) || clock.call>=deadline
      admitted=true; grant.write('G')
    when "S\\n"
      raise unless admitted && !started; started=true; receipt.write(line)
    when "W\\n"
      raise unless started && !witnessing; witnessing=true; grant.write('W'); grant.close
    when "N\\n"
      raise if started; terminal=line; break
    when /\\AE (?:[0-9]+ -|- SIG[A-Z0-9]+)\\n\\z/
      raise unless witnessing; proved=true; terminal=line.chomp+" #{stopping ? 1 : 0}\\n"; break
    else
      eof=line.nil?; break
    end
  end
  if terminal && admitted
    _,status=Process.wait2(owner); owner=nil
    raise unless status.success?; receipt.write(terminal); exit! 0
  end
ensure
  if !admitted
    grant.close if grant && !grant.closed? # sole grant writer; no G was attempted
    if owner
      alive.close unless alive.closed?
      # Retire the only spawner and any anchor in its reserved task group
      # BEFORE reaping that direct child (its PID cannot yet be reused).
      begin; Process.kill('KILL',owner); rescue Errno::ESRCH; end
      stop_group.call
      # Before G, both helpers retain the write end for life; nobody writes.
      # EOF plus the observer's real wait, not a signal request, close cleanup.
      raise unless IO.select([retired],nil,nil,2) && retired.read(1).nil?
      Process.wait2(owner) # a helper wait, never a candidate exit
    end
    receipt.write("N\\n"); exit! 0
  elsif owner && !proved
    begin
      unless eof
        # The only spawner is still our unreaped child. If S is missing,
        # retire it before signalling a group it might still be populating.
        begin; Process.kill('KILL',owner); rescue Errno::ESRCH; end
        unless started
          until_at=clock.call+2
          while (left=until_at-clock.call)>0 && IO.select([events],nil,nil,left)
            break if events.read_nonblock(128,nil,exception:false).nil?
          end
        end
      end
    ensure
      stop_group.call unless signal_attempted
    end
  end
end
exit! 1`;
function sandbox(args,work,signal) {
  return new Promise((resolve,reject)=>{
    const child=spawn('/usr/bin/ruby',['--disable=gems,rubyopt','-e',superviseTask,'--',work,LAUNCHER,...args],{cwd:'/',env:{},detached:true,stdio:['pipe','pipe','ignore','pipe']});
    let ended=false,count=0,problem,report='',grace;const chunks=[];
    const finish=result=>{
      if(ended)return;ended=true;clearTimeout(timer);clearTimeout(grace);signal?.removeEventListener('abort',abort);
      child.stdin.destroy();child.stdout.destroy();child.stdio[3].destroy();child.unref();result?resolve(result):reject(fail('candidate_unknown'));
    };
    const stop=reason=>{
      if(problem || ended)return;problem=reason;child.stdin.end('!');
      grace=setTimeout(()=>finish(null),2000); // a stop request is not a receipt
    };
    const abort=()=>stop('candidate_failed'),timer=setTimeout(abort,120000);
    child.stdin.on('error',()=>{}); // EPIPE alone establishes neither launch nor exit.
    child.stdout.on('data',b=>{if(!problem){count+=b.length;if(count>MAX_WIRE)stop('candidate_protocol');else chunks.push(b);}});
    child.stdout.on('error',abort);child.once('error',()=>finish(null));
    child.once('exit',(code,sig)=>{if(code!==0 || sig!==null)finish(null);});
    child.stdio[3].on('error',()=>finish(null)).on('data',b=>{if(report.length+b.length>64)return finish(null);report+=b.toString('latin1');});
    child.once('close',(code,sig)=>{
      if(code===0 && sig===null && report==='N\n')return finish({notSubmitted:true});
      const m=/^S\nE (?:(0|[1-9]\d{0,2}) -|- (SIG[A-Z0-9]+)) ([01])\n$/.exec(report);
      if(code!==0 || sig!==null || !m || m[0]!==report || Number(m[1])>255)return finish(null);
      const exit={code:m[1]===undefined?null:Number(m[1]),signal:m[2]??null};
      finish({exit,problem:problem??(m[3]==='1' || exit.code!==0?'candidate_failed':null),bytes:problem?null:Buffer.concat(chunks)});
    });
    signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
  });
}

// Only the winner holds this function. A persisted claim is an identifier,
// not a bearer credential. Runs checks the function against its live row.
const handoffs=new WeakMap(), received=new WeakMap();
const unconfirmed=()=>Object.assign(fail('candidate_handoff_unconfirmed'),{status:'interrupted'});
// A schedule capability cannot acknowledge bytes. Only the exact result
// returned to its holder carries the second, process-local capability.
export function recordDeliveryHandoff(store,id,work,candidate){
  const issued=received.get(candidate);
  if(!issued || issued.store!==store || issued.id!==id || issued.work!==work || store.db.isTransaction)throw unconfirmed();
  return issued.record(candidate);
}
export function ownsDeliveryExecution(work,store,row){
  const h=handoffs.get(work);
  return !!h && h.store===store && h.runId===row?.id && h.claim===row.repairAdmission && h.intent===row.repairIntent;
}
// A bounded explanation accompanies the existing cancellation evidence.
export function toolPreparationFailure(row,reason){
  if(row?.source==='collaboration' && ['tool_executor_unavailable','tool_reviewer_unavailable','tool_preparation_failed'].includes(reason))
    return {claim:row.repairAdmission??null,intent:row.repairIntent??null,reason};
  return null;
}
// The same protected deployments admitted for the initial repair must still
// exist at the trusted ref write. This is a read-only check, never a launch.
export function recheckToolDeployments(work,host,f,root,paths){
  const h=handoffs.get(work);need(h?.toolDeployments && h.store===host.store && h.repairRef===f.repairRef);
  toolRole(host,f,root,root,paths,'repair',{verifyImage:true,pinned:h.toolDeployments.executor});
  toolRole(host,f,root,root,paths,'review',{verifyImage:true,pinned:h.toolDeployments.reviewer});
  return {...h.toolDeployments};
}

function cleanScratch(parent, work, entry) {
  if(work)spawnSync(LAUNCHER,['-D','WORK='+work,'-p',cleanupProfile,'/bin/rm','-rf','--',work],{cwd:'/',env:{},stdio:'ignore',timeout:3000,killSignal:'SIGKILL'});
  for(const p of [entry,join(parent,'request')])if(p)try{unlinkSync(p);}catch{}
  try{rmdirSync(parent);}catch{}
}

export const maxFormalPackageBytes = 512 * MB;
const sameFormalFile=(a,b)=>b.isFile() && b.nlink===1n && ['dev','ino','size','ctimeNs'].every(k=>a[k]===b[k]);
export function assertFormalPackageFile({file,identity}) {
  need(sameFormalFile(identity,canonical(file)));
}
// Copy from the fixed output slot only after the isolated build group ended.
// Hash the very bytes copied; a publisher never receives the sandbox path.
export function readFormalPackage(file, {destination,expected}={}) {
  const identity=canonical(file), size=Number(identity.size);
  need(identity.isFile() && identity.nlink===1n && size>0 && size<=maxFormalPackageBytes);
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  let out;
  try {
    need(sameFormalFile(identity,fstatSync(fd,{bigint:true})));
    if(destination)out=openSync(destination,'wx',0o400);
    const hash=createHash('sha256'), chunk=Buffer.allocUnsafe(MB);
    for(let offset=0;offset<size;){
      const n=readSync(fd,chunk,0,Math.min(chunk.length,size-offset),offset);need(n>0);
      hash.update(chunk.subarray(0,n));
      if(out!==undefined)for(let written=0;written<n;){const count=writeSync(out,chunk,written,n-written);need(count>0);written+=count;}
      offset+=n;
    }
    assertFormalPackageFile({file,identity});
    const digest=hash.digest('hex');need(expected===undefined || digest===expected);
    return {file:destination??file,digest,size,identity:destination?canonical(destination):identity};
  }catch(error){if(out!==undefined)unlinkSync(destination);throw error;}
  finally {if(out!==undefined)closeSync(out);closeSync(fd);}
}
export const hasFormalBuildDeployments = deployments => exact(deployments,['executor','reviewer']) && hash(deployments.executor) && hash(deployments.reviewer);
const archiveReferenceError=()=>Object.assign(Error('formal_archive_reference_unverified'),{code:'formal_archive_reference_unverified'});
function formalArchiveReference(bytes, facts) {
  // A small JSON header binds the full runtime commitment to this request.
  // The remainder is the actual compiled assertion, taken from the same pipe.
  const end=bytes.indexOf(10);
  if(end<0 || end>4096 || end===bytes.length-1)throw archiveReferenceError();
  let receipt;
  try {receipt=JSON.parse(decode(bytes.subarray(0,end)));}
  catch {throw archiveReferenceError();}
  if(!exact(receipt,['schema','contentsDigest',...Object.keys(facts)]) || receipt.schema!=='delivery-formal-archive/v1' ||
    !hash(receipt.contentsDigest) || !Object.entries(facts).every(([key,value])=>receipt[key]===value))throw archiveReferenceError();
  return {contentsDigest:receipt.contentsDigest,assertionDigest:fingerprint(bytes.subarray(end+1))};
}

// Called only by the formal owner after the exact Git installation grant.
// The installation builder is admitted afresh without changing candidate roles.
export function formalInstallationDeployments(host,finding,root,paths,formalBuilder) {
  const builder=toolRole(host,finding,root,root,paths,'build',{verifyImage:true,formalBuilder});
  const reviewer=toolRole(host,finding,root,root,paths,'review',{verifyImage:true});
  need(builder.ex.entry!==reviewer.ex.entry && builder.ex.sha256!==reviewer.ex.sha256);
  return {executor:builder.identity,reviewer:reviewer.identity};
}
export async function buildFormalToolPackage(host, {finding, root, path, commit, tree, version, assertion, inputs, deployments, formalBuilder, permit, signal, destination}) {
  need(hasFormalBuildDeployments(deployments) && typeof permit==='function' && !signal?.aborted && !host.store.db.isTransaction);
  const check=staged=>{
    need(permit() && !signal?.aborted);
    const builder=toolRole(host,finding,root,root,[path],'build',{staged,verifyImage:true,pinned:deployments?.executor,formalBuilder});
    const reviewer=toolRole(host,finding,root,root,[path],'review',{verifyImage:true,pinned:deployments?.reviewer});
    need(permit() && !signal?.aborted);
    return {builder,identities:{executor:builder.identity,reviewer:reviewer.identity}};
  };
  const initial=check();
  const {ex}=initial.builder, image=fileBytes(ex.entry,128*MB,ex.sha256);
  const nonce=randomBytes(32).toString('hex');
  const parent=mkdtempSync(join(ex.scratchRoot,`formal-${nonce}-`)), entry=join(parent,'entry'), work=join(parent,'work'), request=join(parent,'request');
  let attempted=false, confirmedEnd=false;
  try {
    writeFileSync(entry,image,{flag:'wx',mode:0o500});mkdirSync(work,{mode:0o700});
    const files=inputs.map(({path,bytes,mode})=>{
      const staged=join(work,path);need(within(work,staged) && staged!==work);
      mkdirSync(dirname(staged),{recursive:true,mode:0o700});
      const stagedMode=mode==='100755'?0o755:0o644;
      writeFileSync(staged,bytes,{flag:'wx',mode:0o600});
      chmodSync(staged,stagedMode); // The private parent still protects the approved inputs.
      const sha256=fingerprint(bytes);
      fileBytes(staged,bytes.length,sha256);
      need((stat(staged).mode&0o777n)===BigInt(stagedMode));
      return {path,sha256,mode};
    });
    const reviewedInput=files.find(input=>input.path===path);
    need(reviewedInput);
    const inputsDigest=fingerprint(files);
    writeFileSync(request,JSON.stringify({schema:'delivery-formal-build/v1',nonce,commit,tree,version,
      snapshot:'git-tree',dirty:false,files,reviewedInput,output:'package',...(assertion&&{assertion,inputsDigest})}),{flag:'wx',mode:0o400});
    const staged=[[parent,true],[work,true],[entry,false],[request,false]];
    const run=async (phase,profile)=>{
      need(fingerprint(check(staged).identities)===fingerprint(initial.identities));
      attempted=true;confirmedEnd=false;
      const args=['-D','ENTRY='+entry,'-D','WORK='+work,'-D','REQUEST='+request,'-p',
        profile+'\n(allow file-read* (literal (param "REQUEST")))',entry,phase,nonce,request];
      const waited=await sandbox(args,work,signal);
      confirmedEnd=true;
      const succeeded=!waited.notSubmitted && !waited.problem && waited.exit.code===0 && waited.exit.signal===null;
      if(!succeeded && phase==='formal-bundle' && !signal?.aborted)throw archiveReferenceError();
      need(succeeded);
      need(fingerprint(check(staged).identities)===fingerprint(initial.identities));
      return waited;
    };
    // The pinned recipe derives its reference from the staged inputs as data.
    // Read it before the writable phase can create a package or modify the tree.
    const reference=assertion && formalArchiveReference((await run('formal-bundle',referenceProfile)).bytes,{nonce,commit,tree,version,inputsDigest});
    const waited=await run('formal-build',writableCandidateProfile);
    const output=readFormalPackage(join(work,'package'),{destination});
    need(permit() && !signal?.aborted);
    return {output,files,...reference,proof:fingerprint([nonce,commit,tree,version,files,initial.identities,waited.exit,reference??null,output.digest])};
  }finally{if(!attempted || confirmedEnd)cleanScratch(parent,work,entry);}
}
// Pass the returned function itself to Runs.schedule, not a wrapper.
export function prepareDeliveryExecution(host,runId,{signal:taskSignal,toolRepairWork}={}) {
  need(taskSignal===undefined || taskSignal instanceof AbortSignal && !taskSignal.aborted);
  const checked=(launch,staged,pinned)=>{try{return binding(host,runId,launch,staged,pinned);}catch(error){throw error?.toolBlockReason?error:fail('executor_blocked');}};
  const {store}=host;
  const duplicate=()=>{throw fail('delivery_repair_already_claimed');};
  const row=store.runRecord(runId);
  if(row?.repairAdmission)duplicate();
  const original=toolRepairWork && handoffs.get(toolRepairWork);
  if(toolRepairWork)need(original?.store===store && original.repairRef===row?.repairRef && original.toolDeployments && ['verify','review','build'].includes(row.deliveryExecution?.phase));
  const initial=checked(false,undefined,original?.toolDeployments),frozen=initial.seal,claim=randomBytes(32).toString('hex');
  // Reserve before the first read. Only Store metadata in these short CASes;
  // neither policy/Git, callbacks, nor sandbox processes run in a transaction.
  const write=fn=>store.atomic(()=>fn(store.runRecord(runId)),{deliveryFindings:true});
  write(now=>{
    if(now?.repairAdmission)duplicate();need(fingerprint(now)===fingerprint(initial.r));
    need(store.updateRun(runId,{repairAdmission:claim}));
  });
  const handoff={store,runId,claim,repairRef:initial.f.repairRef,toolDeployments:original?null:initial.toolDeployments};let used=false;
  const bindCurrent=(launch,staged)=>checked(launch,staged,initial.toolDeployments);
  const start=async({signal=taskSignal}={})=>{
    if(used)duplicate();
    need((taskSignal===undefined || taskSignal===signal) && (signal===undefined || signal instanceof AbortSignal) && !signal?.aborted);used=true;
    const {r,task,o,f,ex,seal}=bindCurrent(true);need(seal===frozen && r.repairAdmission===claim && !r.repairIntent);
    let parent,work,entry,intent,result,receipt,attempted=false,confirmedEnd=false;
    try {
      let image;
      try{image=fileBytes(ex.entry,128*MB,ex.sha256);}catch(error){throw f.targetType==='business'?error:deploymentProblem(task.phase);}
      const inputs=[];let remaining=MAX_WIRE;
      for(const file of task.files){
        const p=join(r.cwd,file.path);
        if(file.sha256===null){need(!lstatSync(p,{throwIfNoEntry:false}));continue;}
        const bytes=fileBytes(p,Math.min(remaining,MB),file.sha256);need(!bytes.includes(0));decode(bytes);remaining-=bytes.length;inputs.push([file.path,bytes]);
      }
      const nonce=randomBytes(32).toString('hex');
      parent=mkdtempSync(join(ex.scratchRoot,`task-${nonce}-`));entry=join(parent,'entry');work=join(parent,'work');
      writeFileSync(entry,image,{flag:'wx',mode:0o500});mkdirSync(work,{mode:0o700});
      for(const [path,bytes] of inputs){const p=join(work,path);mkdirSync(dirname(p),{recursive:true,mode:0o700});writeFileSync(p,bytes,{flag:'wx',mode:0o600});}
      let review;
      if(task.phase==='review'){
        const before=host.reviewBefore(r,f);need(Buffer.isBuffer(before) && before.length<=MB && fingerprint(before)===f.observedVersion && inputs.length===1);
        review={snapshotId:task.snapshotId,path:inputs[0][0],before:decode(before),after:decode(inputs[0][1])};
      }
      const request=JSON.stringify({schema:'delivery-task/v1',runId,repairRef:f.repairRef,phase:task.phase,nonce,expected:o.expected,actual:o.actual,observedVersion:f.observedVersion,faultDigest:f.faultDigest,files:task.files,...(review&&{review})});
      // The candidate sees only a fresh copy, never a host worktree, Git metadata,
      // owner file, home, socket, publisher, environment or inherited control fd.
      const input=join(parent,'request');writeFileSync(input,request,{flag:'wx',mode:0o400});
      const args=['-D','ENTRY='+entry,'-D','WORK='+work,'-D','REQUEST='+input,'-p',(task.phase==='review'?candidateProfile:writableCandidateProfile)+'\n(allow file-read* (literal (param "REQUEST")))',entry,task.phase,nonce,input];
      write(now=>{
        if(now?.repairIntent)duplicate();need(now?.repairAdmission===claim && fingerprint(now)===fingerprint(r));
        need(store.updateRun(runId,{repairIntent:nonce})); // never resubmit on recovery, even without a terminal receipt
      });
      handoff.intent=intent=nonce;
      const last=bindCurrent(true,[[parent,true],[work,true],[entry,false],[input,false]]);need(last.seal===frozen && last.r.repairAdmission===claim && last.r.repairIntent===nonce && !signal?.aborted);
      attempted=true;
      const waited=await sandbox(args,work,signal);
      if(waited.notSubmitted){attempted=false;throw fail('executor_blocked');} // affirmative private pre-admission receipt only
      const executionEndedAt=Date.now();confirmedEnd=true;let {problem}=waited;
      if(!problem)try{
        if(task.phase==='review'){
          need(waited.bytes.length<=65536);const wire=JSON.parse(decode(waited.bytes));
          need(exact(wire,['schema','nonce','review']) && wire.schema==='delivery-review/v1' && wire.nonce===nonce && exact(wire.review,['snapshotId','verdict','summary','findings']));
          result={review:wire.review}; // data only; the review owner judges the pinned snapshot
        }else result=decodeDeliveryCandidate(waited.bytes,nonce,task.files);
      }catch{problem='candidate_protocol';}
      // Even after finish('unknown') the original sender can record its real
      // wait. No authority to hand off a result follows from this write.
      receipt={claim,intent:nonce,...waited.exit,problem};
      write(now=>{
        if(!ownsDeliveryExecution(start,store,now) || now.repairExit || now.repairNotSubmitted===nonce)duplicate();
        if(!store.updateRun(runId,{executionEnded:true,executionEndedAt,repairExit:receipt}))throw fail('candidate_unknown');
      });
      if(problem)throw Object.assign(fail(problem),{status:'failed'});
    }catch(error){
      if(intent && !attempted)try{
        write(now=>{
          need(now?.repairAdmission===claim && now.repairIntent===intent && !now.repairExit);
          const reason=initial.toolDeployments&&toolPreparationFailure(now,error?.toolBlockReason??'tool_preparation_failed');
          need(store.updateRun(runId,{repairNotSubmitted:intent,...(reason&&{repairPreparation:reason})}));
        });
      }catch{throw fail('candidate_unknown');}
      if(error?.toolBlockReason || ['candidate_failed','candidate_protocol','candidate_unknown','delivery_repair_already_claimed'].includes(error?.code))throw error;
      throw fail(attempted?'candidate_unknown':'executor_blocked'); // Never assert non-submission after attempting spawn.
    }
    finally{
      if(parent && (!attempted || confirmedEnd))cleanScratch(parent,work,entry);
    }
    // Outside the writer, recheck the actual owner and task before returning
    // bytes. Losing that handoff never erases the wait or restarts execution.
    const current=()=>{
      const final=bindCurrent('handoff');
      need(!signal?.aborted && final.seal===frozen && ownsDeliveryExecution(start,store,final.r) && fingerprint(final.r.repairExit)===fingerprint(receipt));
      return final;
    };
    const refused=reason=>Object.assign(unconfirmed(),reason?{toolBlockReason:reason}:{});
    try{current();}catch(error){throw refused(error?.toolBlockReason);}
    const ack={claim,intent,candidateDigest:fingerprint(result)};
    const alreadyRecorded=now=>{
      if(!ownsDeliveryExecution(start,store,now) || !now.executionEnded || !now.repairExit || fingerprint(now.repairExit)!==fingerprint(receipt))throw unconfirmed();
      if(!now.repairHandoff)return false;
      if(fingerprint(now.repairHandoff)!==fingerprint(ack))throw unconfirmed();
      return true;
    };
    // No result bytes are persisted. Check authority outside the writer; inside
    // it, bind the acknowledgement to those same Run, finding and owner rows.
    const ownerRevisions=()=>[o.deliveryId,r.workflowId].map(id=>id?store.workRecord('wb_deliveries',id)?.revision:null);
    received.set(result,{store,id:runId,work:start,record(candidate){
      try{if(fingerprint(candidate)!==ack.candidateDigest)throw unconfirmed();}catch{throw unconfirmed();}
      if(alreadyRecorded(store.runRecord(runId)))return {confirmed:true};
      const owners=ownerRevisions();let final,toolBlockReason;
      try{final=current();}catch(error){toolBlockReason=error?.toolBlockReason;}
      return write(now=>{
        if(alreadyRecorded(now))return {confirmed:true};
        if(fingerprint(owners)!==fingerprint(ownerRevisions()) || signal?.aborted || store.deliveryFindings.finding(f.id)?.revision!==task.findingRevision)return {confirmed:false};
        if(!final)return {confirmed:false,toolBlockReason};
        if(fingerprint(now)!==fingerprint(final.r))return {confirmed:false};
        if(!store.updateRun(runId,{repairHandoff:ack}))throw unconfirmed();
        return {confirmed:true};
      });
    }});
    return result;
  };
  handoffs.set(start,handoff);return start;
}
