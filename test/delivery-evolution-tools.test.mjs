import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { coordinateInput, reviewing } from './fixtures/dark-room-review.mjs';
import { findingAcceptanceRef } from '../packages/god-workflow/finding-routing.mjs';
import { join } from 'node:path';
import { DeliveryToolRepository } from '../src/evolution-repository.mjs';
import { Store } from '../src/store.mjs';
import { Gateway } from '../src/gateway.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';
import { fingerprint as digest } from '../src/evolution-policy.mjs';
import { deliveryRepositoryDigest } from '../src/delivery-evolution-policy.mjs';

const bad='const value = ;\n', good='const value = 1;\n', file='helper.cjs';
const shellQuote=s=>"'"+s.replaceAll("'","'\\''")+"'";
const response=(changes,artifacts)=>`printf '%s' '{"schema":"delivery-candidate/v1","nonce":"'"$2"'","changes":'${shellQuote(JSON.stringify(changes))}',"artifacts":'${shellQuote(JSON.stringify(artifacts))}'}'`;
async function fixture(t,mode='ok',type='plugin',f=workbenchFixture(t)) {
  const argument=mode==='node-check',root=argument?f.repo:join(f.repo,'registered'),scratch=join(f.dir,'scratch');
  if(!argument)mkdirSync(root);mkdirSync(scratch,{mode:0o700});
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false','-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-C',root,...args],{encoding:'utf8'}).trim();
  const shebang='#!'+realpathSync(process.execPath)+'\n',old=(argument?'':shebang)+bad;
  const fixed=mode==='false-green'?old+'// private reviewer expected const value = 1;\n':(argument||mode==='lost-entry'?'':shebang)+good;
  if(!argument)git('init','-q');
  writeFileSync(join(root,file),old,{mode:argument?0o644:0o755});writeFileSync(join(root,'personal.txt'),'base');git('add','.');
  if(mode==='nonexec-blob')git('update-index','--chmod=-x',file);
  git('commit','-qm','fixture');const base=git('rev-parse','HEAD');
  writeFileSync(join(root,'personal.txt'),'custom');writeFileSync(join(root,'scratch.txt'),'untracked');
  if(mode==='old-version')writeFileSync(join(root,file),old+'// uncommitted version\n');
  const reply=(name,script)=>{const entry=join(f.dir,name);writeFileSync(entry,script,{mode:0o500});return {kind:'macos-seatbelt/v1',entry,sha256:digest(script),scratchRoot:scratch};};
  const artifacts=[{name:'bundle',base64:Buffer.from(fixed).toString('base64')}];
  if(mode==='multi')artifacts.unshift({name:'notes',base64:Buffer.from([0,1,2,255]).toString('base64')});
  const buildOutput=mode==='build-empty'?[{name:'bundle',base64:''}]:artifacts;
  const executor=reply('repair',`#!/bin/bash\nset -eu\ncase "$1" in\nrepair) ${mode==='repair-failed'?'exit 1':response([{path:file,text:mode==='bad-fix'?old:fixed}],[])};;\nverify) [[ $(<helper.cjs) == ${shellQuote(fixed.trimEnd())} ]] || exit 3; ${mode==='verify-failed'?'exit 1':response([],[])};;\nbuild) [[ $(<helper.cjs) == ${shellQuote(fixed.trimEnd())} ]] || exit 4; ${mode==='build-failed'?'exit 1':response([],buildOutput)};;\n*) exit 2;;\nesac\n`);
  // Separate protected image, fresh process, no model or credential service. It
  // reads the complete before/after review material supplied by the host.
  const reviewer=reply('reviewer',`#!/bin/bash\nset -eu\n[[ "$1" == review ]]\nIFS= read -r request < "$3" || :\n[[ "$request" == *'const value = ;'* && "$request" == *'const value = 1;'* ]]\n[[ "$request" =~ \\"snapshotId\\":\\"([a-f0-9]{64})\\" ]]\nsnapshot="\${BASH_REMATCH[1]}"\n${mode==='old-review'?"snapshot="+digest('old'):''}\nreport='{\"snapshotId\":\"'"$snapshot"'\",\"verdict\":\"${mode==='review-failed'?'blocked':'pass'}\",\"summary\":\"private fixture review\",\"findings\":[]}'\nprintf '%s' '{"schema":"delivery-review/v1","nonce":"'"$2"'","review":'"$report"'}'\n`);
  const server=createServer(async(req,res)=>{for await(const _ of req){}res.writeHead(200,{'content-type':'application/json'});res.end('{"suggestion":"tool"}');});await new Promise(ok=>server.listen(0,'127.0.0.1',ok));t.after(()=>new Promise(ok=>server.close(ok)));const origin='http://127.0.0.1:'+server.address().port;
  f.config.configPath=join(f.dir,'owner.json');const target={sourceProject:'p',project:'p',type,targetId:'registered-helper',repositoryRoot:root,repositoryDigest:deliveryRepositoryDigest(f.config,'p',root),allowedPaths:[mode==='wrong-path'?'other.cjs':file],repair:mode!=='observe',executor,reviewer:mode==='same-reviewer'?executor:reviewer,buildInputs:[file],artifactNames:artifacts.map(a=>a.name).sort()};
  f.config.deliveryEvolution={enabled:true,observeProjects:['p'],targets:mode==='unregistered'?[]:[target],attribution:{origin},egress:[{sourceProject:'p',recipient:'attr_'+digest(origin),purpose:'attribution',fields:['expected','actual']}]};writeFileSync(f.config.configPath,JSON.stringify(f.config),{mode:0o600});
  const p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,verificationCommands:[argument?[realpathSync(process.execPath),'--check',file]:[join(root,file)]]});
  return {...f,root,git,base,target,old,fixed,async exercise(){let d=await f.start();await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'fixture',requestKey:crypto.randomUUID()});await f.w.idle();await f.finish(d.id);await f.gateway.idle();const obs=f.store.deliveryFindings.list(d.id).items.find(o=>o.actual==='exit:1');assert.ok(obs,'real host check did not capture the bounded syntax failure');return {key:obs.evidenceRef,finding:obs.findingId&&f.store.deliveryFindings.finding(obs.findingId)};}};
}

test('registered tool goes from the real failed workflow check through review to an immutable clean-build handoff',async t=>{
  const f=await fixture(t);const schedule=f.gateway.runs.schedule.bind(f.gateway.runs);let competingAdoptions=0,other;
  f.gateway.runs.schedule=(row,...args)=>{
    if(row.deliveryExecution?.phase==='repair'){
      const s=new Store(f.config.stateDir,f.config);other=new Gateway({config:f.config,store:s,agents:[],messenger:{},log(){}});
      const claimed=s.deliveryFindings.finding(row.repairRef.slice(7));other.deliveryAttribution.routing.adoptClaim(claimed,claimed.claimEventKey);competingAdoptions++;
      assert.equal(other.evolution.tools.job(row.repairRef).activeRunId,row.id);
    }
    return schedule(row,...args);
  };
  let result;try{result=await f.exercise();}finally{if(other){other.runs.close();await other.close();await other.idle();other.store.close();}}
  assert.equal(competingAdoptions,1);
  const {key,finding}=result,tools=f.gateway.evolution.tools;
  assert.equal(finding?.progress,'committed');
  const h=tools.handoff(finding.repairRef);assert.ok(h);
  assert.equal(h.commit,f.git('rev-parse',h.ref));assert.equal(h.base,f.base);
  assert.equal(f.git('rev-parse',h.commit+'^'),f.base);assert.equal(f.git('diff','--name-only',f.base,h.commit),file);
  assert.equal(f.git('show',h.commit+':'+file),f.fixed.trim());assert.equal(f.git('rev-parse','HEAD'),f.base);
  assert.equal(readFileSync(join(f.root,file),'utf8'),f.old);assert.equal(readFileSync(join(f.root,'personal.txt'),'utf8'),'custom');
  assert.equal(readFileSync(join(f.root,'scratch.txt'),'utf8'),'untracked');assert.equal(f.git('diff','--cached','--name-only'),'');
  assert.deepEqual(h.regression,{schema:'node-stdin-check/v2',path:file,invocation:'direct',entry: f.old.split('\n',1)[0],gitMode:'100755',mode:'commonjs',nodeVersion:process.versions.node,evidenceKey:key,faultDigest:finding.faultDigest,observedVersion:digest(f.old),sha256:digest(f.fixed),code:0});assert.deepEqual(h.cleanVerify.regression,h.regression);assert.equal(h.cleanVerify.commit,h.commit);
  assert.equal(h.artifacts[0].sha256,digest(f.fixed));assert.equal(h.review.verdict,'pass');assert.equal(h.review.reviewer,f.target.reviewer.sha256);
  assert.notEqual(h.verify.runId,h.cleanVerify.runId);assert.notEqual(f.store.runRecord(h.verify.runId).cwd,f.store.runRecord(h.cleanVerify.runId).cwd);
  assert.equal(f.store.runRecord(h.cleanVerify.runId).cwd,f.store.runRecord(h.buildRunId).cwd);
  assert.equal(f.store.runRecord(h.review.runId).repairHandoff.candidateDigest,h.review.resultDigest);
  assert.equal(f.store.deliveryFindings.operations(finding.repairRef).length,0);assert.deepEqual(f.store.evolutionRecords(),[]);
  f.gateway.deliveryAttribution.routing.adoptClaim(finding,key);await f.gateway.idle();assert.deepEqual(f.store.runRecords().filter(r=>r.repairRef===finding.repairRef).map(r=>r.deliveryExecution?.phase).sort(),['build','repair','review','verify','verify']);
  writeFileSync(join(h.artifactDir,'bundle'),'different artifact');assert.equal(tools.handoff(finding.repairRef),null);
});

for(const mode of ['observe','unregistered','wrong-path','old-version','same-reviewer','no-reviewer','missing-isolation','same-image','existing-check'])test('no writable execution without matching source, scope and deployment: '+mode,async t=>{
  const f=await fixture(t,mode);
  if(mode==='existing-check')writeFileSync(join(f.root,'.git','hooks','pre-commit'),'#!/bin/false\n',{mode:0o700}); // must stop, not run or ignore this check
  if(mode==='no-reviewer')delete f.target.reviewer;
  if(mode==='missing-isolation')f.target.executor.entry=join(f.dir,'absent');
  if(mode==='same-image')f.target.reviewer.sha256=f.target.executor.sha256;
  writeFileSync(f.config.configPath,JSON.stringify(f.config));const {finding}=await f.exercise();
  assert.equal(f.store.runRecords().filter(r=>r.purpose==='delivery-repair'&&r.repairIntent).length,0);
  assert.equal(f.git('for-each-ref','--format=%(refname)','refs/heads/darwin-delivery-repair'),'');assert.equal(f.git('rev-parse','HEAD'),f.base);
  if(mode==='observe')assert.equal(finding?.owner,'pending');
  if(['same-reviewer','no-reviewer','same-image','old-version','existing-check','missing-isolation'].includes(mode))assert.equal(finding?.progress,'blocked');
  if(['wrong-path','unregistered'].includes(mode))assert.equal(finding,undefined);
});
for(const [mode,stoppedAt] of [['repair-failed','repair'],['bad-fix','repair'],['verify-failed','verify'],['review-failed','review'],['old-review','review'],['build-failed','build'],['build-empty','build']])test('a failed or obsolete step never reaches the publisher: '+mode,async t=>{
  const committed=stoppedAt==='build';
  const f=await fixture(t,mode,committed?'darwin':'skill'),{key,finding}=await f.exercise();const tools=f.gateway.evolution.tools,job=tools.job(finding.repairRef);
  assert.equal(job.stoppedAt,stoppedAt);assert.equal(finding.progress,committed?'committed':'blocked');assert.equal(tools.handoff(finding.repairRef),null);
  if(['bad-fix','review-failed','old-review','build-empty'].includes(mode)){
    const run=f.store.runRecord(job.activeRunId);
    assert.equal(run.state,'completed');assert.equal(run.repairExit.code,0);assert.ok(run.repairHandoff);
  }
  const original=f.store.deliveryFindings.list(finding.claimDeliveryId).items.find(o=>o.evidenceRef===key);
  assert.equal(original.findingId,finding.id);assert.equal(original.blockedReason,'tool_stage_failed');
  if(committed)assert.equal(original.version,job.commit);
  const count=f.store.runRecords().length;f.gateway.deliveryAttribution.routing.adoptClaim(finding,key);await f.gateway.idle();assert.equal(f.store.runRecords().length,count);
  assert.equal(f.git('for-each-ref','--format=%(refname)','refs/heads/darwin-delivery-repair'),committed?job.ref:'');assert.deepEqual(f.store.evolutionRecords(),[]);assert.deepEqual(f.store.deliveryFindings.operations(finding.repairRef),[]);
});
test('owner revocation after the actual review handoff prevents the trusted ref update',async t=>{
  const f=await fixture(t);const runs=f.gateway.runs,ack=runs.confirmDeliveryResult.bind(runs);let revoked=false;
  runs.confirmDeliveryResult=(id,work,candidate)=>{const r=ack(id,work,candidate);if(r.deliveryExecution.phase==='review'){revoked=true;const disk=JSON.parse(readFileSync(f.config.configPath));disk.deliveryEvolution.targets[0].repair=false;writeFileSync(f.config.configPath,JSON.stringify(disk));}return r;};
  const {finding}=await f.exercise();assert.ok(revoked);assert.equal(finding.progress,'blocked');assert.equal(finding.blockedReason,'tool_preparation_failed');
  assert.equal(f.git('for-each-ref','--format=%(refname)','refs/heads/darwin-delivery-repair'),'');assert.equal(f.gateway.evolution.tools.handoff(finding.repairRef),null);
});
for(const drift of ['bytes','executable mode'])test('the promoted candidate must still match the actual reviewed file: '+drift,async t=>{
  const f=await fixture(t);const promote=DeliveryToolRepository.prototype.promote;let intent;
  DeliveryToolRepository.prototype.promote=function(ref,commit,permit){
    intent=f.store.runRecords().find(r=>r.toolRepair?.ref===ref).toolRepair;assert.equal(intent.stage,'commit_intent');
    const path=join(intent.workspace,file);
    if(drift==='bytes')writeFileSync(path,'// changed after review\n');else chmodSync(path,0o600);
    return promote.call(this,ref,commit,permit);
  };
  try{const {finding}=await f.exercise();assert.ok(intent);assert.equal(finding.progress,'blocked');assert.equal(f.gateway.evolution.tools.job(finding.repairRef).error,'tool_ref_not_submitted');assert.equal(f.git('for-each-ref','--format=%(refname)','refs/heads/darwin-delivery-repair'),'');}
  finally{DeliveryToolRepository.prototype.promote=promote;}
});
test('different bytes and two passing roles do not repair the witnessed syntax failure',async t=>{
  const f=await fixture(t,'false-green'),runsOwner=f.gateway.runs,receive=runsOwner.confirmDeliveryResult.bind(runsOwner);let verdict;
  runsOwner.confirmDeliveryResult=(id,work,candidate)=>{const row=receive(id,work,candidate);if(row.deliveryExecution.phase==='review')verdict=candidate.review;return row;};
  const {finding}=await f.exercise(),j=f.gateway.evolution.tools.job(finding.repairRef);assert.notEqual(digest(f.fixed),finding.observedVersion);
  assert.equal(verdict?.verdict,'pass');assert.equal(verdict.snapshotId,j.snapshotId);assert.equal(j.error,'tool_syntax_not_verified');
  const runs=f.store.runRecords().filter(r=>r.repairRef===finding.repairRef);for(const phase of ['verify','review'])assert.ok(runs.find(r=>r.deliveryExecution.phase===phase && r.state==='completed' && r.repairHandoff));
  assert.equal(finding.progress,'blocked');assert.equal(f.git('for-each-ref','--format=%(refname)','refs/heads/darwin-delivery-repair'),'');assert.equal(f.gateway.evolution.tools.handoff(finding.repairRef),null);
});
test('inspection after the ref changes does not fence the live sender out of its clean build',async t=>{
  const f=await fixture(t),s=new Store(f.config.stateDir,f.config),other=new Gateway({config:f.config,store:s,agents:[],messenger:{},log(){}});
  const promote=DeliveryToolRepository.prototype.promote;let sent=0,readback;
  DeliveryToolRepository.prototype.promote=function(...args){promote.apply(this,args);sent++;
    const ref=s.runRecords().find(r=>r.toolRepair?.ref===args[0]).repairRef;readback=other.evolution.tools.inspect(ref);
    assert.equal(readback.commit,f.git('rev-parse',args[0]));assert.equal(other.evolution.tools.handoff(ref),null);
    assert.ok(other.workflow.db.ownership.valid(readback.resource,'tool-repair',ref,readback.generation));
  };
  try{const {finding}=await f.exercise();assert.equal(sent,1);assert.equal(readback.stage,'committed');const h=other.evolution.tools.handoff(finding.repairRef);assert.ok(h,'only the already-admitted sender may finish the build');
    assert.equal(h.commit,readback.commit);assert.equal(other.workflow.db.ownership.valid(readback.resource,'tool-repair',finding.repairRef,readback.generation),false);assert.equal(h.artifacts[0].sha256,digest(f.fixed));assert.equal(s.runRecords().filter(r=>r.repairRef===finding.repairRef && r.deliveryExecution.phase==='build').length,1);
  }finally{DeliveryToolRepository.prototype.promote=promote;other.runs.close();await other.close();await other.idle();s.close();}
});
for(const mode of ['no-deployment','reviewer-missing','reviewer-image','reviewer-scratch','reviewer-kind','no-build-recipe'])test('preflight stops before any dispatch: '+mode,async t=>{
  const f=await fixture(t);
  if(mode==='no-deployment')for(const key of ['executor','reviewer','buildInputs','artifactNames'])delete f.target[key];
  if(mode==='reviewer-missing')f.target.reviewer.entry=join(f.dir,'missing-reviewer');
  if(mode==='reviewer-image')f.target.reviewer.sha256=digest('different deployed bytes');
  if(mode==='reviewer-scratch')f.target.reviewer.scratchRoot=f.target.repositoryRoot;
  if(mode==='reviewer-kind')f.target.reviewer.kind='unbound';
  if(mode==='no-build-recipe')delete f.target.buildInputs;
  const runs=f.gateway.runs,schedule=runs.schedule.bind(runs),diagnostic=f.gateway.diagnostic.bind(f.gateway);
  let dispatches=0;const events=[];
  runs.schedule=(r,...args)=>{if(r.deliveryExecution)dispatches++;return schedule(r,...args);};
  f.gateway.diagnostic=(event,...args)=>{
    if(['evolution.tool_binding_unavailable','evolution.tool_preparation_failed'].includes(event))events.push([event,...args]);
    return diagnostic(event,...args);
  };
  writeFileSync(f.config.configPath,JSON.stringify(f.config));const {finding}=await f.exercise();
  assert.equal(finding?.progress,'blocked');assert.equal(dispatches,0);
  const job=f.gateway.evolution.tools.job(finding.repairRef);
  const row=f.store.deliveryFindings.list(finding.claimDeliveryId).items.find(o=>o.findingId===finding.id);
  if(mode==='no-deployment'){
    assert.equal(job,undefined);assert.equal(row.blockedReason,'tool_executor_unavailable');
    assert.deepEqual(events,[['evolution.tool_binding_unavailable',{}]]);
  }else if(mode==='no-build-recipe'){
    assert.equal(job,undefined);assert.equal(row.blockedReason,'tool_preparation_failed');
    assert.deepEqual(events,[['evolution.tool_preparation_failed',{status:row.blockedReason}]]);
  }else{
    assert.equal(job.error,'executor_blocked');assert.equal(row.blockedReason,'tool_reviewer_unavailable');
    assert.deepEqual(events,[]);
  }
  assert.equal(f.store.runRecords().filter(r=>r.repairRef===finding.repairRef&&r.repairIntent).length,0);
});
for(const takeover of [false,true])test('first dispatch rechecks the executor image after staging'+(takeover?' with takeover':''),async t=>{
  const f=await fixture(t),update=f.store.updateRun.bind(f.store);let repairRun,recovered;
  if(takeover){
    const peer=new Store(f.config.stateDir,f.config),other=new Gateway({config:f.config,store:peer,agents:[],messenger:{},log(){}});
    t.after(async()=>{other.runs.close();await other.close();await other.idle();peer.close();});
    const runs=f.gateway.runs,finish=runs.finish.bind(runs);
    runs.finish=(id,...args)=>{
      if(id===repairRun&&!recovered){
        const row=peer.runRecord(id);assert.equal(row.repairNotSubmitted,row.repairIntent);
        other.runs.recover();other.evolution.tools.recover(other.deliveryAttribution.routing);
        recovered=other.evolution.tools.job(row.repairRef);
      }
      return finish(id,...args);
    };
  }
  f.store.updateRun=(id,patch,...rest)=>{
    const row=update(id,patch,...rest);
    if(row?.toolRepair && patch.repairIntent){
      repairRun=id;const {entry}=f.target.executor;
      chmodSync(entry,0o700);writeFileSync(entry,'#!/bin/bash\nexit 0\n');chmodSync(entry,0o500);
    }
    return row;
  };
  const {finding}=await f.exercise(),row=f.store.runRecord(repairRun);
  assert.equal(finding.progress,'blocked');assert.equal(row.state,'cancelled');
  assert.ok(row.repairIntent);assert.equal(row.repairNotSubmitted,row.repairIntent);assert.equal(row.repairExit,undefined);
  assert.equal(finding.blockedReason,'tool_executor_unavailable');
  if(takeover)assert.equal(recovered?.stage,'stopped');
});
test('a replacement reviewer with identical bytes is not the originally admitted deployment',async t=>{
  const f=await fixture(t),runs=f.gateway.runs,receive=runs.confirmDeliveryResult.bind(runs);let replaced=false;
  runs.confirmDeliveryResult=(...args)=>{
    const row=receive(...args);
    if(!replaced && row.deliveryExecution.phase==='verify'){
      const {entry}=f.target.reviewer;const bytes=readFileSync(entry);
      renameSync(entry,entry+'.previous');writeFileSync(entry,bytes,{mode:0o500});replaced=true;
    }
    return row;
  };
  const {finding}=await f.exercise();assert.ok(replaced);assert.equal(finding.blockedReason,'tool_reviewer_unavailable');
  assert.equal(f.store.runRecords().filter(r=>r.deliveryExecution?.phase==='review'&&r.repairIntent).length,0);
});
for(const role of ['executor','reviewer'])test('ref promotion rechecks full '+role+' deployment',async t=>{
  const f=await fixture(t),path=join(f.dir,'distinct-review-scratch');mkdirSync(path,{mode:0o700});
  f.target.reviewer.scratchRoot=path;writeFileSync(f.config.configPath,JSON.stringify(f.config));
  const promote=DeliveryToolRepository.prototype.promote;let reached=false;
  DeliveryToolRepository.prototype.promote=function(...args){reached=true;chmodSync(f.target[role].scratchRoot,0o755);return promote.apply(this,args);};
  try{
    const {finding}=await f.exercise();assert.ok(reached);assert.equal(finding.progress,'blocked');
    assert.equal(finding.blockedReason,`tool_${role}_unavailable`);
    assert.equal(f.git('for-each-ref','--format=%(refname)','refs/heads/darwin-delivery-repair'),'');
  }finally{DeliveryToolRepository.prototype.promote=promote;}
});
test('reviewer disappears between admission and first dispatch',async t=>{
  const f=await fixture(t),runs=f.gateway.runs,schedule=runs.schedule.bind(runs);
  runs.schedule=(r,...args)=>{
    if(r.deliveryExecution?.phase==='repair')renameSync(f.target.reviewer.entry,join(f.dir,'retired-reviewer'));
    return schedule(r,...args);
  };
  const {finding}=await f.exercise(),row=f.store.runRecord('tool-'+finding.repairRef);
  assert.equal(finding.progress,'blocked');assert.equal(row.state,'cancelled');assert.ok(row.repairAdmission);assert.equal(row.repairExit,undefined);
  if(row.repairIntent)assert.equal(row.repairNotSubmitted,row.repairIntent);
});
test('review dispatch rechecks the deployment after staging the authenticated image',async t=>{
  const f=await fixture(t),update=f.store.updateRun.bind(f.store);let reviewRun;
  f.store.updateRun=(id,patch,...rest)=>{
    const row=update(id,patch,...rest);
    if(row?.deliveryExecution?.phase==='review' && patch.repairIntent){
      reviewRun=id;const {entry}=f.target.reviewer;const original=readFileSync(entry,'utf8');
      chmodSync(entry,0o700);writeFileSync(entry,original+'\n# renewed local fixture\n');chmodSync(entry,0o500);
    }
    return row;
  };
  const {finding}=await f.exercise();assert.ok(reviewRun);const row=f.store.runRecord(reviewRun);
  assert.equal(finding.progress,'blocked');assert.equal(row.state,'cancelled');
  assert.ok(row.repairIntent);assert.equal(row.repairNotSubmitted,row.repairIntent);assert.equal(row.repairExit,undefined);
});
for(const [stage,point,role] of [
  ['verify','prepare','executor'],['clean_verify','dispatch','reviewer'],['build','receive','reviewer'],
  ['review','confirm','reviewer'],['build','ready','executor'],
])test(`tool stage ${stage} retains both original deployments at ${point}`,async t=>{
  const f=await fixture(t),runs=f.gateway.runs,tools=f.gateway.evolution.tools;
  const reviewScratch=join(f.dir,'independent-scratch');mkdirSync(reviewScratch,{mode:0o700});
  f.target.reviewer.scratchRoot=reviewScratch;writeFileSync(f.config.configPath,JSON.stringify(f.config));
  const retire=()=>chmodSync(f.target[role].scratchRoot,0o755);
  const confirm=runs.confirmDeliveryResult.bind(runs),update=f.store.updateRun.bind(f.store);
  let changed=false,refusal;
  if(point==='ready'){
    const manifest=tools.manifest.bind(tools);
    tools.manifest=(...args)=>{const checked=manifest(...args);changed=true;retire();return checked;};
  }
  runs.confirmDeliveryResult=(id,work,candidate)=>{
    const run=f.store.runRecord(id),active=tools.job(run.repairRef)?.stage;
    if(point==='confirm' && active===stage){changed=true;retire();}
    let row;try{row=confirm(id,work,candidate);}catch(error){if(point==='confirm' && active===stage)refusal=error;throw error;}
    if(point==='prepare' && active==='repair'){
      const {entry}=f.target.executor,bytes=readFileSync(entry);
      renameSync(entry,entry+'.previous');writeFileSync(entry,bytes,{mode:0o500});changed=true;
    }
    return row;
  };
  f.store.updateRun=(id,patch,...args)=>{
    const row=update(id,patch,...args);
    if((point==='dispatch'&&patch.repairIntent || point==='receive'&&patch.repairExit) && tools.job(row?.repairRef)?.stage===stage){changed=true;retire();}
    return row;
  };
  const {key,finding}=await f.exercise(),j=tools.job(finding.repairRef),run=f.store.runRecord(j.activeRunId);
  assert.ok(changed);assert.equal(j.stage,'stopped');assert.equal(j.stoppedAt,stage);
  const original=f.store.deliveryFindings.list(finding.claimDeliveryId).items.find(row=>row.evidenceRef===key);
  assert.equal(original.findingId,finding.id);assert.equal(original.blockedReason,`tool_${role}_unavailable`);
  assert.equal(tools.handoff(finding.repairRef),null);
  if(point==='ready'){
    assert.equal(run.state,'completed');assert.ok(run.repairHandoff);
  }else if(point==='prepare'){
    assert.equal(run.state,'cancelled');assert.equal(run.repairAdmission,undefined);assert.equal(run.repairExit,undefined);
  }else if(point==='dispatch'){
    assert.equal(run.state,'cancelled');assert.ok(run.repairIntent);assert.equal(run.repairNotSubmitted,run.repairIntent);assert.equal(run.repairExit,undefined);
  }else{
    assert.equal(run.repairHandoff,undefined);
    assert.equal(run.state,'interrupted');assert.equal(run.repairExit.code,0);assert.equal(run.repairExit.intent,run.repairIntent);
    assert.equal(run.recoveryReason,'candidate_handoff_unconfirmed');
    if(point==='confirm')assert.equal(refusal?.toolBlockReason,`tool_${role}_unavailable`);
  }
  if(['clean_verify','build'].includes(stage)){
    assert.equal(original.progress,'committed');assert.equal(original.version,j.commit);assert.equal(f.git('rev-parse',j.ref),j.commit);
  }else assert.equal(original.progress,'blocked');
  assert.equal(f.store.runRecords().filter(row=>row.repairRef===finding.repairRef && row.deliveryExecution.phase===run.deliveryExecution.phase).length,stage==='clean_verify'?2:1);
});
test('a real queued tool cancellation labels the original finding as not submitted',async t=>{
  const f=await fixture(t),runs=f.gateway.runs,schedule=runs.schedule.bind(runs),capacity=runs.capacity.bind(runs);let queued;
  runs.capacity=row=>row.id===queued?false:capacity(row);
  runs.schedule=(row,...args)=>{
    if(!row.toolRepair)return schedule(row,...args);
    queued=row.id;const task=schedule(row,...args);assert.equal(task.queued,true);runs.cancel(queued);return task;
  };
  const {key,finding}=await f.exercise(),run=f.store.runRecord(queued);
  assert.equal(run.state,'cancelled');assert.equal(run.repairIntent,undefined);assert.equal(run.repairExit,undefined);
  const original=f.store.deliveryFindings.list(finding.claimDeliveryId).items.find(row=>row.evidenceRef===key);
  assert.equal(original.findingId,finding.id);assert.equal(original.progress,'blocked');assert.equal(original.blockedReason,'tool_run_not_submitted');
});
for(const mode of ['lost-entry','nonexec-blob','node-check'])test('original invocation semantics: '+mode,async t=>{
  const f=await fixture(t,mode),{finding}=await f.exercise();assert.ok(finding);
  if(mode==='node-check'){const h=f.gateway.evolution.tools.handoff(finding.repairRef);assert.ok(h);assert.equal(h.regression.invocation,'node-check');assert.equal(h.regression.gitMode,'100644');}
  else{assert.equal(finding.progress,'blocked');assert.equal(f.git('for-each-ref','--format=%(refname)','refs/heads/darwin-delivery-repair'),'');}
});
for(const early of [true,false])test('multi-artifact bytes must match the authenticated build at adoption and readback: '+early,async t=>{
  const f=await fixture(t,'multi'),tools=f.gateway.evolution.tools,manifest=tools.manifest.bind(tools);let changed=false;
  const replacement=Buffer.from([8,7,6,5]);
  tools.manifest=(j,...args)=>{if(early&&!changed){writeFileSync(join(tools.artifactDir(j),'notes'),replacement);changed=true;}return manifest(j,...args);};
  const {finding}=await f.exercise(),ref=finding.repairRef,j=tools.job(ref);assert.equal(finding.progress,'committed');
  if(early){assert.ok(changed);assert.equal(tools.handoff(ref),null);assert.notEqual(j.stage,'ready');return;}
  const h=tools.handoff(ref);assert.ok(h);const notes=h.artifacts.find(a=>a.name==='notes');assert.deepEqual(notes,{name:'notes',sha256:digest(Buffer.from([0,1,2,255])),size:4});
  const id='tool-'+ref,legacy={...j};delete legacy.buildOrder;f.store.updateRun(id,{toolRepair:legacy});assert.equal(tools.handoff(ref),null,'legacy record has no authenticated output order');
  writeFileSync(join(h.artifactDir,'notes'),replacement);f.store.updateRun(id,{toolRepair:{...j,artifacts:j.artifacts.map(a=>a.name==='notes'?{...a,sha256:digest(replacement)}:a)}});
  assert.equal(tools.handoff(ref),null,'local manifest and file agree but build receipt witnesses different bytes');
});
for(const stage of ['repair','verify','review','clean_verify','build'])test('startup closes only the interrupted unsubmitted tool stage: '+stage,async t=>{
  const f=await fixture(t),s=new Store(f.config.stateDir,f.config),other=new Gateway({config:f.config,store:s,agents:[],messenger:{},log(){}}),tools=other.evolution.tools;
  const scheduled=f.gateway.runs.schedule.bind(f.gateway.runs);let observed;
  f.gateway.runs.schedule=(r,...args)=>{
    const j=r.repairRef&&tools.job(r.repairRef);
    if(!observed&&j?.stage===stage&&r.id===j.activeRunId){
      tools.recover(other.deliveryAttribution.routing);assert.equal(tools.job(r.repairRef).stage,stage);
      other.runs.recover();assert.equal(s.runRecord(r.id).state,'cancelled');tools.recover(other.deliveryAttribution.routing);
      const after=tools.job(r.repairRef),saved=s.deliveryFindings.finding(j.findingId);
      observed={stage:after.stage,from:after.stoppedAt,progress:saved.progress,reason:saved.blockedReason,held:other.workflow.db.ownership.valid(j.resource,'tool-repair',r.repairRef,j.generation)};
      throw Error('private fixture sender ended before dispatch');
    }return scheduled(r,...args);
  };
  try{await f.exercise();assert.deepEqual(observed,{stage:'stopped',from:stage,progress:['build','clean_verify'].includes(stage)?'committed':'blocked',reason:'tool_run_not_submitted',held:false});}
  finally{other.runs.close();await other.close();await other.idle();s.close();}
});
test('a previously unknown tool stage closes only after its own non-submission proof',async t=>{
  const f=await fixture(t),runs=f.gateway.runs,tools=f.gateway.evolution.tools;
  const update=f.store.updateRun.bind(f.store);let intent,runId;
  f.store.updateRun=(id,patch,...rest)=>{
    const row=update(id,patch,...rest);
    if(row?.toolRepair && patch.repairIntent){
      runId=id;intent=patch.repairIntent;
      renameSync(f.target.reviewer.entry,join(f.dir,'retired-reviewer'));
    }
    if(id===runId && patch.repairNotSubmitted)throw Error('temporary loss of the pre-dispatch receipt');
    return row;
  };
  const {finding}=await f.exercise(),ref=finding.repairRef,j=tools.job(ref);assert.ok(intent);
  const recover=()=>{runs.recover();tools.recover(f.gateway.deliveryAttribution.routing);};
  const held=()=>f.w.db.ownership.valid(j.resource,'tool-repair',ref,j.generation);
  assert.equal(f.store.runRecord(runId).state,'unknown');assert.equal(j.stage,'unknown');assert.ok(held());
  recover();assert.equal(tools.job(ref).rev,j.rev);assert.ok(held());
  update(runId,{repairNotSubmitted:intent});recover();
  assert.equal(f.store.runRecord(runId).state,'cancelled');assert.equal(tools.job(ref).stage,'stopped');
  assert.equal(f.store.deliveryFindings.finding(finding.id).progress,'blocked');assert.equal(held(),false);
});
for(const [mode,stage,replaceLease] of [['repair-failed','repair'],['build-failed','build'],['repair-failed','repair',true]])test('takeover closes the exact failed tool exit: '+stage+(replaceLease?' with successor lease':''),async t=>{
  const f=await fixture(t,mode),s=new Store(f.config.stateDir,f.config),other=new Gateway({config:f.config,store:s,agents:[],messenger:{},log(){}});
  const runs=f.gateway.runs,schedule=runs.schedule.bind(runs),finish=runs.finish.bind(runs),tools=other.evolution.tools;let result;
  runs.finish=(id,...args)=>{
    const r=f.store.runRecord(id);
    return r?.deliveryExecution?.phase===stage&&r.repairExit?.problem==='candidate_failed'?r:finish(id,...args);
  };
  runs.schedule=(r,...args)=>{
    const job=schedule(r,...args);if(r.deliveryExecution?.phase!==stage)return job;
    return {...job,done:job.done.catch(error=>{
      const j=tools.job(r.repairRef),before=s.runRecord(r.id),owner=other.workflow.db.ownership;
      assert.equal(j.stage,stage);assert.equal(before.repairExit?.problem,'candidate_failed');assert.equal(before.state,'starting');
      tools.recover(other.deliveryAttribution.routing);assert.equal(tools.job(r.repairRef).rev,j.rev);
      other.runs.recover();assert.equal(s.runRecord(r.id).state,'failed');
      if(replaceLease){
        owner.release(j.resource,'tool-repair',r.repairRef,j.generation);
        const successor=owner.claim(j.resource,'tool-repair','successor-fixture');tools.recover(other.deliveryAttribution.routing);
        result=[tools.job(r.repairRef).rev===j.rev,owner.valid(j.resource,'tool-repair','successor-fixture',successor.generation)];
        throw error;
      }
      if(stage==='repair'){
        const valid=before.repairExit;
        for(const notEvidence of [null,{...valid,intent:digest('other intent')},{...valid,code:0,problem:null}]){
          s.updateRun(r.id,{repairExit:notEvidence});tools.recover(other.deliveryAttribution.routing);
          assert.equal(tools.job(r.repairRef).rev,j.rev);assert.ok(owner.valid(j.resource,'tool-repair',r.repairRef,j.generation));
        }
        s.updateRun(r.id,{repairExit:valid});
      }
      tools.recover(other.deliveryAttribution.routing);
      const saved=s.deliveryFindings.finding(j.findingId),after=tools.job(r.repairRef);
      result=[after.stage,after.stoppedAt,saved.progress,saved.version,owner.valid(j.resource,'tool-repair',r.repairRef,j.generation),j.commit??null,saved.blockedReason];
      throw error;
    })};
  };
  try{
    await f.exercise();assert.ok(result);
    if(replaceLease){assert.deepEqual(result,[true,true]);return;}
    assert.deepEqual(result.slice(0,5),['stopped',stage,stage==='build'?'committed':'blocked',result[5],false]);
    assert.equal(result[6],'tool_stage_failed');
  }finally{other.runs.close();await other.close();await other.idle();s.close();}
});
test('unsubmitted recovery cannot release a replacement lease',async t=>{
  const f=await fixture(t),tools=f.gateway.evolution.tools;let observed;
  tools.execute=(j,r)=>{
    f.gateway.runs.recover();assert.equal(f.store.runRecord(r.id).state,'cancelled');
    const owner=f.w.db.ownership;owner.release(j.resource,'tool-repair',j.repairRef,j.generation);
    const replacement=owner.claim(j.resource,'tool-repair','other-fixture');tools.recover(f.gateway.deliveryAttribution.routing);
    observed={unchanged:tools.job(j.repairRef).rev===j.rev,held:owner.valid(j.resource,'tool-repair','other-fixture',replacement.generation)};
  };
  const {finding}=await f.exercise();assert.deepEqual(observed,{unchanged:true,held:true});assert.equal(finding.progress,'claimed');
});
for(const action of ['member','pause','integrate','integrate-before-adoption','revoke-egress','rebind-source'])test('real room progression during independent tool repair: '+action,async t=>{
  const checks=[];let adopt,tools;
  const f=await reviewing(t,{checks,checked:false,async beforeStart(w){const target=await fixture(t,'ok','plugin',w);checks.push([join(target.root,file)]);tools=w.gateway.evolution.tools;adopt=tools.adopt.bind(tools);tools.adopt=()=>{};}});
  let a=f.active().find(a=>a.purpose==='coordinate');const failure=coordinateInput(f).taskFailures.find(t=>t.taskId==='write-one');
  await f.finish(a,f.plan([{type:'request_retry',taskId:failure.taskId,failureEvidenceIds:failure.failureEvidenceIds,reason:'continue local work',repairInstructions:'update business text'}]));
  a=f.active().find(a=>a.mode==='write');writeFileSync(join(a.cwd,'feature.txt'),'updated business text\n');await f.finish(a,f.writeResult(a));
  a=f.active().find(a=>a.purpose==='coordinate');await f.finish(a,f.plan([f.writeTask('other-work',{memberId:'developer-two'})]));
  const member=f.active().find(a=>a.roomTaskId==='other-work');assert.ok(member);
  const obs=f.store.deliveryFindings.list(f.id).items.find(o=>o.findingId),finding=f.store.deliveryFindings.finding(obs.findingId),routing=f.gateway.deliveryAttribution.routing;
  const execute=tools.execute.bind(tools);let resume;tools.execute=(...args)=>{resume=()=>execute(...args);};tools.adopt=adopt;
  if(action!=='integrate-before-adoption'){
    routing.adoptClaim(finding,obs.evidenceRef);await f.w.idle();assert.ok(resume,'host accepted the tool before member completion');
  }
  const before=f.row(),original=routing.source(obs.evidenceRef);writeFileSync(join(member.cwd,'other.txt'),'another member contribution\n');await f.finish(member,f.writeResult(member));
  const candidate=f.candidates().find(c=>c.attemptId===member.id);assert.ok(candidate);assert.ok(f.row().revision>before.revision);
  assert.equal(findingAcceptanceRef(f.row()),findingAcceptanceRef(before));assert.deepEqual(routing.source(obs.evidenceRef).check,original.check);
  if(action==='pause')await f.r.recovery.pause(f.id,f.row().revision);
  if(action.startsWith('integrate')){
    const intent=f.r.integrations.request(f.row(),[candidate.id],f.r.integrations.basis(f.row()));
    assert.equal(f.r.integrations.apply(intent.id).state,'completed');
    assert.notEqual(f.row().workspaces[0].roomSnapshot,before.workspaces[0].roomSnapshot);
  }
  if(action==='revoke-egress'){
    const disk=JSON.parse(readFileSync(f.config.configPath));disk.deliveryEvolution.egress=[];writeFileSync(f.config.configPath,JSON.stringify(disk));
  }
  if(action==='rebind-source'){
    const source=f.store.sourceBinding(before.sourceId);f.store.saveSource({...source,authGeneration:source.authGeneration+1},source.revision);
  }
  if(action==='integrate-before-adoption'){
    routing.adoptClaim(finding,obs.evidenceRef);await f.w.idle();
    assert.equal(tools.job(finding.repairRef),undefined,'the previous check cannot admit repair against the new integration');
    assert.equal(resume,undefined);
    return;
  }
  await resume();const h=tools.handoff(finding.repairRef);
  if(action==='member')assert.ok(h,'independent repair retained its original check, assertion and permission');
  else{assert.equal(h,null);assert.equal(f.store.deliveryFindings.finding(finding.id).progress,'blocked');}
});

for(const endRecorded of [true,false])test(`a lost local promotion response is inspected on reopen, never resubmitted or built from unknown (sender end recorded: ${endRecorded})`,async t=>{
  const f=await fixture(t,'ok','darwin');let promotions=0;const promote=DeliveryToolRepository.prototype.promote;
  // A lost final local write leaves exactly the same durable evidence as an
  // interrupted process. The new connection must not assume the sender died.
  const update=f.store.updateRun.bind(f.store);f.store.updateRun=(id,patch,...rest)=>{
    if(!endRecorded && patch.toolRepair?.senderEnded)throw Error('sender end receipt not saved');
    return update(id,patch,...rest);
  };
  DeliveryToolRepository.prototype.promote=function(...args){promote.apply(this,args);promotions++;throw Error('lost private Git acknowledgement');};
  try{
    const {finding}=await f.exercise(),ref=finding.repairRef,j=f.gateway.evolution.tools.job(ref);assert.equal(finding.progress,'claimed');assert.equal(j.stage,'commit_intent');assert.equal(f.git('rev-parse',j.ref),j.commit);
    const s=new Store(f.config.stateDir,f.config),g=new Gateway({config:f.config,store:s,agents:[],messenger:{},log(){}});
    try{const tools=g.evolution.tools;assert.equal(tools.handoff(ref),null);
      // Both readers witness the same actual ref before the second CAS. A lost
      // receipt does not turn a stale reader into a sender or a startup error.
      const atomic=s.atomic.bind(s);let raced=false;s.atomic=(fn,opts)=>{if(!raced && opts?.deliveryFindings){raced=true;assert.equal(f.gateway.evolution.tools.inspect(ref).stage,'committed');}return atomic(fn,opts);};
      tools.recover(g.deliveryAttribution.routing);assert.ok(raced);assert.equal(tools.inspect(ref).stage,'committed');assert.equal(s.deliveryFindings.finding(finding.id).progress,'committed');assert.equal(g.workflow.db.ownership.valid(j.resource,'tool-repair',ref,j.generation),!endRecorded);assert.equal(tools.handoff(ref),null);assert.equal(s.runRecords().filter(r=>r.repairRef===ref).length,3);assert.equal(promotions,1);}
    finally{g.runs.close();await g.close();await g.idle();s.close();}
  }finally{DeliveryToolRepository.prototype.promote=promote;}
});
