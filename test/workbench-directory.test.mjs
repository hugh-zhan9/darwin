import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {workbenchFixture} from './fixtures/workbench.mjs';
const directoryFixture=t=>{const f=workbenchFixture(t),other=join(f.dir,'other');cpSync(f.repo,other,{recursive:true});f.config.projects.p=f.dir;return{...f,other};};
async function startDirectory(f,extra={}){const options={directoryMode:true,directory:f.dir},p=await f.w.prepare('p','42','story',undefined,undefined,options),d=await f.w.start({projectId:'p',objectId:'42',type:'story',snapshotId:p.snapshotId,mappingRevision:p.mappingRevision,requestKey:randomUUID(),...options,...extra});await f.w.idle();return f.w.view(d.id);}

test('non-Git project directory starts a single readonly scope analysis and validates the involved repositories',async t=>{
 const f=directoryFixture(t);let d=await startDirectory(f);assert.equal(f.calls[0].cwd,f.dir);assert.equal(f.calls[0].mode,'inspect');assert.deepEqual(d.repositories,[]);
 d=await f.finish(d.id,{extra:{repositories:['repo','other']}});assert.equal(d.stage,'design');assert.deepEqual(d.repositories,[f.repo,f.other]);assert.equal(f.calls.filter(c=>c.method==='create').length,2);
});
test('scope analysis cannot select an outside or non-Git directory and does not create write worktrees',async t=>{
 const f=directoryFixture(t);let d=await startDirectory(f);d=await f.finish(d.id,{extra:{repositories:['../outside']}});assert.equal(d.state,'blocked');assert.equal(d.workspaces.length,0);assert.ok(f.calls.every(c=>c.mode!=='write'));
});
test('project settings accept a non-Git directory with no preset checks or repositories',async t=>{
 const f=directoryFixture(t),p=f.w.project('p'),saved=f.w.saveProject('p',p.revision,{...p,directoryMode:true,directory:f.dir,repositories:[],verificationCommands:[],environments:[]});assert.equal(saved.directory,f.dir);assert.deepEqual(saved.repositories,[]);
});

async function beginDevelopment(f,extra={}){let d=await startDirectory(f,extra);d=await f.finish(d.id,{extra:{repositories:['repo','other']}});d=await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,note:'确认两仓库方案',approveImplementation:true,requestKey:randomUUID()});await f.w.idle();return f.w.view(d.id);}
test('all involved repositories get isolated worktrees on one branch before any development and original changes survive',async t=>{
 const {git}=await import('../packages/god-core/workspaces.mjs');const f=directoryFixture(t);writeFileSync(join(f.repo,'main.txt'),'user local edit\n');let d=await beginDevelopment(f);
 assert.equal(d.workspaces.filter(Boolean).length,2);for(const ws of d.workspaces){assert.notEqual(ws.path,ws.root);assert.equal(git(ws.path,['branch','--show-current']),d.branchName);}
 assert.equal(readFileSync(join(f.repo,'main.txt'),'utf8'),'user local edit\n');assert.equal(readFileSync(join(d.workspaces[0].path,'main.txt'),'utf8'),'baseline\n');
 assert.match(f.calls.findLast(c=>c.method==='start').input[0].text,/isolatedWorkspaces/);assert.match(f.calls.findLast(c=>c.method==='start').input[0].text,new RegExp(d.workspaces[1].path));
});
test('directory development supplies checks without project presets, then freezes the whole repository set for review',async t=>{
 const f=directoryFixture(t);let d=await beginDevelopment(f);writeFileSync(join(d.workspaces[0].path,'main.txt'),'a change\n');
 d=await f.finish(d.id,{extra:{checks:[[process.execPath,'-e','process.stdout.write("actual-check")']],checkReason:'验证变更'}});
 writeFileSync(join(d.workspaces[1].path,'main.txt'),'b change\n');d=await f.finish(d.id,{extra:{checks:[],checkReason:'仅说明文案，无可执行测试'}});
 assert.equal(d.stage,'verify');assert.equal(d.repoIndex,0);assert.equal(d.verificationSet.length,2);assert.equal(d.checkEvidence[0][0].stdout,'actual-check');assert.deepEqual(d.checkEvidence[1],[]);assert.match(d.verificationNotes[1],/说明/);
 d=await f.finish(d.id);d=await f.finish(d.id);assert.equal(d.state,'verified');
});
test('cross-repository changes during review invalidate the entire verification set and can be explicitly reverified',async t=>{
 const f=directoryFixture(t);let d=await beginDevelopment(f);for(let i=0;i<2;i++)d=await f.finish(d.id,{extra:{checks:[],checkReason:'说明修改，无运行检查'}});
 d=await f.finish(d.id);writeFileSync(join(d.workspaces[0].path,'main.txt'),'changed while reviewing other repository\n');d=await f.finish(d.id);
 assert.equal(d.state,'blocked');assert.equal(d.stage,'verify');assert.equal(d.repoIndex,0);assert.equal(d.verificationSet,null);assert.match(d.error,/重新验证全部仓库/);
 await f.w.continue(d.id,d.revision);await f.w.idle();d=f.w.view(d.id);d=await f.finish(d.id);d=await f.finish(d.id);assert.equal(d.state,'verified');
});

test('automatic publication rejects production and unclassified environments before creating a delivery',async t=>{
 for(const environment of ['prod','production','qa-prod','staging']){const f=directoryFixture(t);await assert.rejects(startDirectory(f,{autoRelease:{enabled:true,environments:[environment]}}));assert.equal(f.w.list().length,0);}
});

async function automaticFixture(t,{ambiguous=false,unknown=false,deferGit=false,auto=true}={}){
 const f=directoryFixture(t),{git}=await import('../packages/god-core/workspaces.mjs');
 for(const [i,repo]of[f.repo,f.other].entries()){git(repo,['config','user.name','Fixture']);git(repo,['config','user.email','fixture@example.invalid']);const remote=join(f.dir,'remote-'+i+'.git');git(repo,['init','--bare',remote]);git(repo,['remote','add','origin',remote]);}
 let deploys=0;
 f.w.releases.adapter={
  targets:async cwd=>[{environment:'tx-youfi-qa-sg',job:cwd.endsWith('-0')?'a':'b'},...(ambiguous?[{environment:'other-qa',job:'second'}]:[])],
  inspectTarget:async(environment,job)=>({host:'console.example.test',tenant:'fixture',environment,job,serviceId:'service-'+job}),
  target:async env=>env,deploy:async()=>{deploys++;if(unknown)throw Error('unknown transport');return{state:'deployed',receipt:{status:'done'}};},inspect:async()=>({state:'unknown'}),close(){}
 };
 const confirm=f.w.gitChanges.confirm.bind(f.w.gitChanges);if(deferGit)f.w.gitChanges.confirm=async()=>{throw Error('simulated stop before original Git confirmation');};
 let d=await beginDevelopment(f,{autoRelease:{enabled:auto,environments:['qa']}});
 for(const [i,ws]of d.workspaces.entries())writeFileSync(join(ws.path,'main.txt'),'changed '+i+'\n');
 for(let i=0;i<2;i++)d=await f.finish(d.id,{extra:{checks:[],checkReason:'fixture 文本修改，无可执行测试'}});
 d=await f.finish(d.id);d=await f.finish(d.id);
 return{...f,d,deploys:()=>deploys,restoreGit(){f.w.gitChanges.confirm=confirm;}};
}
test('opted-in qa publication uses one shared branch, real isolated commits/pushes, exact targets and no business-completion claim',async t=>{
 const f=await automaticFixture(t),d=f.w.view(f.d.id);assert.equal(d.state,'published');assert.equal(d.autoRelease.status,'published');assert.equal(f.deploys(),2);assert.equal(f.w.releases.row(d.autoRelease.releaseId).state,'verified');
 for(const ws of d.workspaces){const {git}=await import('../packages/god-core/workspaces.mjs');assert.equal(git(ws.path,['branch','--show-current']),d.branchName);assert.equal(git(ws.root,['show','HEAD:main.txt']),'baseline');assert.equal(git(ws.path,['ls-remote','origin','refs/heads/'+d.branchName]).split(/\s+/)[0],git(ws.path,['rev-parse','HEAD']));}
 await assert.rejects(f.w.writebackContext(d.id),/先完成目标环境/);
});
test('ambiguous qa targets stop before any commit/push/deployment and preserve the original task',async t=>{
 const f=await automaticFixture(t,{ambiguous:true}),d=f.w.view(f.d.id);assert.equal(d.state,'verified');assert.equal(d.autoRelease.status,'needs_inspection');assert.equal(f.deploys(),0);assert.equal(d.autoRelease.gitId,undefined);assert.match(d.autoRelease.error,/目标未唯一确定/);
});
test('unknown automatic deployment retains the original operation and explicit continuation never resends it',async t=>{
 const f=await automaticFixture(t,{unknown:true}),d=f.w.view(f.d.id),original=d.autoRelease.releaseId;assert.ok(original);assert.equal(f.deploys(),1);assert.equal(f.w.releases.row(original).state,'unknown');
 await f.w.autoRelease.run(d.id,{explicit:true,expectedRevision:d.revision});await f.w.idle();assert.equal(f.deploys(),1);assert.equal(f.w.row(d.id).autoRelease.releaseId,original);
});
test('adopting a changed requirement clears the earlier automatic publication authorization',async t=>{
 const f=directoryFixture(t);let d=await beginDevelopment(f,{autoRelease:{enabled:true,environments:['test']}});assert.equal(d.autoRelease.authorization.snapshotId,d.snapshotId);
 await f.w.pause(d.id,d.revision);d=await f.finish(d.id,{status:'interrupted'});const fact=f.fact();fact.body='new requirement';fact.version=2;fact.facts[0].text=fact.body;f.setFact(fact);d=await f.w.refreshSource(d.id);f.w.adopt(d.id,d.revision,d.newSnapshotId);await f.w.idle();d=f.w.view(d.id);assert.equal(d.autoRelease.enabled,false);assert.equal(d.autoRelease.authorization,undefined);
});

test('a prepared automatic Git operation survives recovery and explicit continuation confirms the same ID',async t=>{
 const f=await automaticFixture(t,{deferGit:true});let d=f.w.view(f.d.id),gitId=d.autoRelease.gitId;assert.ok(gitId);assert.equal(f.w.db.get('release',gitId).state,'prepared');f.restoreGit();f.w.update(d.id,{autoRelease:{...d.autoRelease,status:'git_prepared',error:null}});f.w.recover();assert.equal(f.w.row(d.id).autoRelease.status,'needs_inspection');assert.match(f.w.row(d.id).autoRelease.error,/原操作/);
 await f.w.autoRelease.run(d.id);assert.equal(f.w.db.get('release',gitId).state,'prepared');d=f.w.view(d.id);await f.w.autoRelease.run(d.id,{explicit:true,expectedRevision:d.revision});await f.w.idle();
 d=f.w.view(d.id);assert.equal(d.autoRelease.gitId,gitId);assert.equal(d.state,'published');assert.equal(f.deploys(),2);assert.equal(f.w.db.all('release').filter(r=>r.kind==='git').length,1);
});
test('cleared automatic authorization prevents even the original prepared Git confirmation from committing',async t=>{
 const f=await automaticFixture(t,{deferGit:true});const d=f.w.row(f.d.id),row=f.w.db.get('release',d.autoRelease.gitId);assert.equal(row.automatic,true);assert.ok(row.authorizationHash);assert.ok(row.targetHash);f.restoreGit();f.w.update(d.id,{autoRelease:{...d.autoRelease,enabled:false,authorization:null}});
 await assert.rejects(f.w.gitChanges.confirm(row.id,{expectedRevision:row.revision,payloadHash:row.payloadHash}),/授权已失效/);assert.equal(f.w.db.get('release',row.id).state,'prepared');assert.equal(f.deploys(),0);
});
test('a later repository check cannot silently replace the code verified by an earlier repository check',async t=>{
 const f=directoryFixture(t);let d=await beginDevelopment(f);const first=d.workspaces[0].path;
 d=await f.finish(d.id,{extra:{checks:[[process.execPath,'-e','process.stdout.write("first")']],checkReason:'first check'}});
 f.w.command=async argv=>{if(argv.at(-1)==='mutates-first')writeFileSync(join(first,'main.txt'),'mutated from later repository check\n');return{code:0,stdout:'check evidence',stderr:''};};
 d=await f.finish(d.id,{extra:{checks:[[process.execPath,'mutates-first']],checkReason:'cross repository build'}});assert.equal(d.state,'blocked');assert.equal(d.stage,'verify');assert.equal(d.repoIndex,0);assert.equal(d.verificationSet,null);assert.match(d.error,/重新验证全部仓库/);assert.ok(!d.artifacts.some(a=>a.stage==='verify'&&a.valid));
});

test('manual publication selects current targets at release time with no saved environments or project checks',async t=>{
 const f=await automaticFixture(t,{auto:false});let d=f.w.view(f.d.id);assert.equal(d.state,'verified');assert.equal(f.deploys(),0);assert.deepEqual(f.w.project('p').environments,[]);
 const targets=await f.w.releases.targets(d.id),preview=f.w.gitChanges.prepare(d.id,{expectedRevision:d.revision,message:'fixture manual release',push:true});await f.w.gitChanges.confirm(preview.id,{expectedRevision:preview.revision,payloadHash:preview.payloadHash});
 d=f.w.view(d.id);const release=await f.w.releases.prepare(d.id,{expectedRevision:d.revision,targets,changeContent:'manual fixture change'});assert.equal(f.deploys(),0);await f.w.releases.confirm(release.id,{expectedRevision:release.revision,payloadHash:release.payloadHash});await f.w.idle();assert.equal(f.deploys(),2);assert.equal(f.w.row(d.id).state,'published');assert.ok(f.w.releases.row(release.id).steps.every(s=>s.verification[0].kind==='platform'));
});
test('changed real target identity rejects the original automatic Git before any write',async t=>{
 const f=await automaticFixture(t,{deferGit:true}),d=f.w.row(f.d.id),row=f.w.db.get('release',d.autoRelease.gitId);f.restoreGit();f.w.releases.adapter.target=async env=>({...env,serviceId:'other-service'});
 await assert.rejects(f.w.gitChanges.confirm(row.id,{expectedRevision:row.revision,payloadHash:row.payloadHash}),/发布目标变化/);assert.equal(f.w.db.get('release',row.id).state,'prepared');assert.equal(f.deploys(),0);
});

test('automatic publication classifies real environment names conservatively',async()=>{
 const {releaseEnvironment}=await import('../packages/god-workflow/auto-release.mjs');for(const env of ['qa','tx-youfi-qa-sg'])assert.equal(releaseEnvironment(env),'qa');for(const env of ['test','aws-test-hk'])assert.equal(releaseEnvironment(env),'test');for(const env of ['prod','production','qa-prod','production-test','test-qa','staging','qa-live'])assert.equal(releaseEnvironment(env),null);
});
test('queued automatic Git rechecks cleared authorization at actual execution and performs no write',async t=>{
 const f=await automaticFixture(t,{deferGit:true}),d=f.w.row(f.d.id),row=f.w.db.get('release',d.autoRelease.gitId);f.restoreGit();let work,resolveDone,rejectDone;const done=new Promise((resolve,reject)=>{resolveDone=resolve;rejectDone=reject;}),schedule=f.gateway.runs.schedule.bind(f.gateway.runs);
 f.gateway.runs.schedule=(run,fn,valid)=>{if(run.purpose==='git'){work=fn;return{done};}return schedule(run,fn,valid);};
 const result=assert.rejects(f.w.gitChanges.confirm(row.id,{expectedRevision:row.revision,payloadHash:row.payloadHash}),/授权已失效/);
 const deadline=Date.now()+2000;while(!work&&Date.now()<deadline)await new Promise(r=>setImmediate(r));assert.ok(work,'Git operation must reach the queue');
 f.w.update(d.id,{autoRelease:{...f.w.row(d.id).autoRelease,enabled:false,authorization:null}});try{resolveDone(await work());}catch(e){rejectDone(e);}await result;assert.equal(f.w.db.get('release',row.id).writeStarted,false);assert.equal(f.w.db.get('release',row.id).state,'failed');assert.equal(f.deploys(),0);
});

test('fixing review comments within the same approved design retains the explicitly selected automatic publication intent',async t=>{
 const f=directoryFixture(t);let d=await beginDevelopment(f,{autoRelease:{enabled:true,environments:['qa']}});for(let i=0;i<2;i++)d=await f.finish(d.id,{extra:{checks:[],checkReason:'fixture 文本，无可执行测试'}});d=await f.finish(d.id,{verdict:'changes',document:'需要按既有方案修复边界'});assert.equal(d.state,'needs_decision');const authorization=d.autoRelease.authorization;
 await f.w.decide(d.id,{expectedRevision:d.revision,note:'按已批准方案修复审查意见，不扩展范围',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);assert.equal(d.stage,'develop');assert.equal(d.autoRelease.enabled,true);assert.deepEqual(d.autoRelease.authorization,authorization);
});

test('explicitly keeping the adopted requirement preserves an already authorized automatic Git/release operation',async t=>{
 const f=await automaticFixture(t,{deferGit:true});let d=f.w.view(f.d.id),gitId=d.autoRelease.gitId,authorization=d.autoRelease.authorization;const next=f.fact();next.body='需求内容更新';next.facts[0].text=next.body;f.setFact(next);
 d=await f.w.refreshSource(d.id);assert.equal(d.sourceChanged,true);
 d=await f.w.keepSource(d.id,{expectedRevision:d.revision,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,issueId:d.sourceIssue.id,requestKey:randomUUID()});assert.deepEqual(d.autoRelease.authorization,authorization);f.restoreGit();
 await f.w.autoRelease.run(d.id,{explicit:true,expectedRevision:d.revision});await f.w.idle();d=f.w.view(d.id);
 assert.equal(d.state,'published');assert.equal(d.autoRelease.gitId,gitId);assert.equal(f.deploys(),2);assert.equal(f.w.db.all('release').filter(r=>r.kind==='git').length,1);
});

test('changed source content cannot prevent read-only inspection of an unknown automatic deployment',async t=>{
 const f=await automaticFixture(t,{unknown:true});let inspections=0;f.w.releases.adapter.inspect=async()=>{inspections++;return{state:'unknown'};};const d=f.w.view(f.d.id),next=f.fact();next.body='新需求';next.facts[0].text=next.body;f.setFact(next);
 await f.w.autoRelease.run(d.id,{explicit:true,expectedRevision:d.revision});assert.equal(inspections,1);assert.equal(f.deploys(),1);assert.equal(f.w.view(d.id).sourceIssue.kind,'changed');assert.equal(f.w.row(d.id).autoRelease.releaseId,d.autoRelease.releaseId);
});

test('pinning after verified publication repairs only the delivery projection and never redeploys or rechecks',async t=>{
 const f=await automaticFixture(t);let d=f.w.view(f.d.id),release=f.w.releases.row(d.autoRelease.releaseId);assert.equal(d.state,'published');
 const next=f.fact();next.body='新版内容';next.facts[0].text=next.body;f.setFact(next);d=await f.w.refreshSource(d.id);
 f.w.update(d.id,{state:'verified',autoRelease:{...d.autoRelease,status:'needs_inspection'}});d=f.w.view(d.id);
 f.w.releases.finalize(release.id);assert.equal(f.w.row(d.id).state,'verified');
 let verifies=0;f.w.releases.verify=async()=>{verifies++;throw Error('must not verify again');};
 const before=f.deploys(),request={expectedRevision:d.revision,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,issueId:d.sourceIssue.id,requestKey:randomUUID()};d=await f.w.keepSource(d.id,request);
 assert.equal(d.state,'published');assert.equal(d.autoRelease.status,'published');assert.equal(f.w.releases.row(release.id).revision,release.revision);assert.equal(f.deploys(),before);assert.equal(verifies,0);
 const revision=d.revision;f.w.releases.finalize(release.id);assert.equal(f.w.row(d.id).revision,revision);await f.w.autoRelease.run(d.id,{explicit:true,expectedRevision:revision});assert.equal(f.deploys(),before);assert.equal(verifies,0);
});

test('an older verified release cannot project completion over changed materials or a different code version',async t=>{
 const f=await automaticFixture(t);let d=f.w.view(f.d.id),release=f.w.releases.row(d.autoRelease.releaseId);
 f.w.update(d.id,{state:'verified',materialDigest:'new-material'});assert.throws(()=>f.w.releases.finalize(release.id),/文档依据/);assert.equal(f.w.row(d.id).state,'verified');
 f.w.update(d.id,{materialDigest:null});f.w.db.update('release',release.id,release.revision,{steps:release.steps.map(s=>({...s,codeSnapshot:'different'}))});assert.throws(()=>f.w.releases.finalize(release.id),/当前代码/);assert.equal(f.w.row(d.id).state,'verified');
});
