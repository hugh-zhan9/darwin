import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { writeFixture } from './fixtures/dark-room-write.mjs';
import { roomBasis, validatePlan } from '../packages/god-workflow/room/protocol.mjs';

async function two(t,files,options={}){const f=await writeFixture(t,options),coord=f.active()[0];await f.finish(coord,f.plan([f.writeTask(),f.writeTask('write-two',{memberId:'developer-two'}),f.writeTask('downstream',{dependencies:['write-one','write-two']})]));
 const attempts=f.active().filter(a=>a.mode==='write');for(let i=0;i<2;i++){for(const [path,text] of Object.entries(files[i])){mkdirSync(join(attempts[i].cwd,path,'..'),{recursive:true});writeFileSync(join(attempts[i].cwd,path),text);}await f.finish(attempts[i],f.writeResult(attempts[i]));}
 return {...f,writes:attempts};}
function request(f){return f.w.db.atomic(()=>f.r.integrations.request(f.row(),f.candidates().map(c=>c.id),f.r.integrations.basis(f.row())));}

test('disjoint candidates integrate as a batch and dependencies start from integrated predecessor bytes',async t=>{
 const f=await two(t,[{'a.txt':'a'},{'b.txt':'b'}]);assert.equal(f.r.tasks(f.id).find(t=>t.id==='downstream').state,'planned');
 const intent=request(f);f.r.integrations.apply(intent.id);await f.w.schedule(f.id);await f.w.idle();
 const downstream=f.active().find(a=>a.roomTaskId==='downstream');assert.ok(downstream?.turnId);assert.equal(readFileSync(join(downstream.cwd,'a.txt'),'utf8'),'a');assert.equal(readFileSync(join(downstream.cwd,'b.txt'),'utf8'),'b');
});

test('same path different results conflict as a whole; original member same purpose and session repairs old logical task',async t=>{
 const f=await two(t,[{'main.txt':'one'},{'main.txt':'two'}]),intent=request(f);assert.equal(intent.state,'conflict');assert.equal(readFileSync(join(f.row().workspaces[0].path,'main.txt'),'utf8'),'baseline\n');assert.equal(f.r.tasks(f.id).find(t=>t.id==='downstream').state,'planned');
 const old=f.writes[0],oldCandidate=f.candidates().find(c=>c.attemptId===old.id);
 f.w.db.atomic(()=>f.r.integrations.retry(f.row(),{taskId:'write-one',repairInstructions:'resolve current integration',failureEvidenceIds:[intent.id]}));await f.w.schedule(f.id);await f.w.idle();
 const repair=f.active().find(a=>a.roomTaskId==='write-one');assert.ok(repair?.turnId);assert.equal(repair.memberId,old.memberId);assert.equal(repair.purpose,old.purpose);assert.equal(repair.sessionId,old.sessionId);assert.notEqual(repair.id,old.id);assert.equal(readFileSync(join(repair.cwd,'main.txt'),'utf8'),'baseline\n');
 writeFileSync(join(repair.cwd,'main.txt'),'resolved');await f.finish(repair,f.writeResult(repair));const task=f.r.tasks(f.id).find(t=>t.id==='write-one');assert.notEqual(task.activeCandidateId,oldCandidate.id);assert.ok(f.w.db.get('artifact',oldCandidate.id));
 assert.throws(()=>f.r.integrations.request(f.row(),[oldCandidate.id],f.r.integrations.basis(f.row())),/候选/);
 const next=f.w.db.atomic(()=>f.r.integrations.request(f.row(),[task.activeCandidateId],f.r.integrations.basis(f.row())));f.r.integrations.apply(next.id);assert.equal(f.r.tasks(f.id).find(t=>t.id==='write-one').state,'accepted');
});

test('only identical full operations deduplicate; case aliases and parent-child paths conflict',async t=>{
 const f=await two(t,[{'main.txt':'identical'},{'main.txt':'identical'}]),intent=request(f);assert.equal(intent.state,'applying');assert.equal(intent.targets[0].changes.length,1);f.r.integrations.apply(intent.id);assert.ok(f.r.tasks(f.id).filter(t=>t.id!=='downstream').every(t=>t.state==='accepted'));
});
for(const [name,left,right] of [['case alias',{'Name.txt':'a'},{'name.txt':'a'}],['parent child',{'parent':'a'},{'parent/child':'a'}]])test(name+' conflicting candidates never write integration',async t=>{
 const f=await two(t,[left,right]),intent=request(f);assert.equal(intent.state,'conflict');for(const p of Object.keys(left))assert.equal(existsSync(join(f.row().workspaces[0].path,p)),false);
});

test('partial write crash holds claims and recovery completes only original known pre/post intent',async t=>{
 const f=await two(t,[{'a.txt':'a'},{'b.txt':'b'}]),intent=request(f);let writes=0;
 assert.throws(()=>f.r.integrations.apply(intent.id,()=>{if(++writes===1)throw Error('injected crash');}),/injected crash/);
 assert.equal(f.w.db.get('roomIntegration',intent.id).state,'unknown');assert.ok(intent.claims.every(c=>f.w.db.ownership.valid(c.resource_key,'release',intent.id,c.generation)));assert.ok(f.r.tasks(f.id).filter(t=>t.id!=='downstream').every(t=>t.state==='reported'));
 assert.throws(()=>request(f),/原整合/);f.r.integrations.recover();f.r.integrations.apply(intent.id);assert.equal(f.w.db.get('roomIntegration',intent.id).state,'completed');assert.equal(readFileSync(join(f.row().workspaces[0].path,'b.txt'),'utf8'),'b');
 assert.equal(f.r.integrations.apply(intent.id).state,'completed');
});

test('third party content after interrupted apply is preserved and keeps original claims and tasks unaccepted',async t=>{
 const f=await two(t,[{'a.txt':'a'},{'b.txt':'b'}]),intent=request(f);assert.throws(()=>f.r.integrations.apply(intent.id,()=>{throw Error('crash');}));
 const path=join(f.row().workspaces[0].path,'a.txt');writeFileSync(path,'human edit');assert.throws(()=>f.r.integrations.apply(intent.id),/第三种内容/);assert.equal(readFileSync(path,'utf8'),'human edit');assert.equal(existsSync(join(f.row().workspaces[0].path,'b.txt')),false);assert.equal(f.w.db.get('roomIntegration',intent.id).state,'unknown');assert.ok(intent.claims.every(c=>f.w.db.ownership.valid(c.resource_key,'release',intent.id,c.generation)));
});

test('changed untouched file, HEAD, stale basis or active candidate cannot be silently integrated',async t=>{
 const f=await two(t,[{'a.txt':'a'},{'b.txt':'b'}]);assert.throws(()=>f.r.integrations.request(f.row(),f.candidates().map(c=>c.id),'stale'),/依据/);
 const path=join(f.row().workspaces[0].path,'human.txt');writeFileSync(path,'human');assert.throws(()=>request(f),/完整整合快照/);assert.equal(readFileSync(path,'utf8'),'human');unlinkSync(path);
 const c=f.candidates()[0],task=f.w.db.get('roomTask',c.roomTaskId);f.w.db.update('roomTask',task.id,task.revision,{activeCandidateId:'unknown'});assert.throws(()=>request(f),/候选/);
});

test('candidate capture waits for native descendants to end and never releases unknown write resources',async t=>{
 const f=await writeFixture(t),coord=f.active()[0];await f.finish(coord,f.plan([f.writeTask()]));const a=f.active().find(a=>a.mode==='write');writeFileSync(join(a.cwd,'main.txt'),'changed');f.gateway.agents.get(a.backend).assertExecutionEnded=async()=>{throw Error('child alive');};await f.finish(a,f.writeResult(a));assert.equal(f.candidates().length,0);assert.equal(f.w.db.get('attempt',a.id).state,'unknown');assert.ok(f.gateway.runs.slots.has(a.runId));
});

test('cross repository crash adopts neither repository until every postimage is confirmed',async t=>{
 const {execFileSync}=await import('node:child_process');
 const f=await writeFixture(t,{directoryRoot:true,setup:f=>{const other=join(f.dir,'other');mkdirSync(other);execFileSync('git',['clone','--quiet',f.repo,other]);f.r.update(f.id,{repositories:[f.repo,other]});}});
 let coord=f.active()[0];await f.finish(coord,f.plan([f.writeTask(),f.writeTask('write-two',{memberId:'developer-two',repoIndex:1})]));
 for(const a of f.active().filter(a=>a.mode==='write')){writeFileSync(join(a.cwd,'main.txt'),'repo '+a.repoIndex);await f.finish(a,f.writeResult(a));}
 const before=f.row().workspaces.map(ws=>ws.roomSnapshot),intent=request(f);assert.equal(intent.claims.length,2);
 assert.throws(()=>f.r.integrations.apply(intent.id,()=>{throw Error('between repos');}));assert.deepEqual(f.row().workspaces.map(ws=>ws.roomSnapshot),before);assert.ok(f.r.tasks(f.id).every(t=>t.state==='reported'));
 f.r.integrations.apply(intent.id);assert.ok(f.r.tasks(f.id).every(t=>t.state==='accepted'));assert.notDeepEqual(f.row().workspaces.map(ws=>ws.roomSnapshot),before);
});

test('full operation mode mismatch conflicts and deletion remains journaled',async t=>{
 const {chmodSync}=await import('node:fs');const f=await writeFixture(t),coord=f.active()[0];await f.finish(coord,f.plan([f.writeTask(),f.writeTask('write-two',{memberId:'developer-two'})]));
 const writes=f.active().filter(a=>a.mode==='write');for(const [n,a] of writes.entries()){writeFileSync(join(a.cwd,'main.txt'),'same bytes');chmodSync(join(a.cwd,'main.txt'),n?0o644:0o755);await f.finish(a,f.writeResult(a));}assert.equal(request(f).state,'conflict');
 const task=f.r.tasks(f.id)[0];f.w.db.atomic(()=>f.r.integrations.retry(f.row(),{taskId:task.id,failureEvidenceIds:[task.integrationConflictId],repairInstructions:'delete obsolete file'}));await f.w.schedule(f.id);await f.w.idle();const a=f.active().find(a=>a.roomTaskId===task.id);unlinkSync(join(a.cwd,'main.txt'));await f.finish(a,f.writeResult(a));
 const candidate=f.w.db.get('roomTask',task.id).activeCandidateId,intent=f.r.integrations.request(f.row(),[candidate],f.r.integrations.basis(f.row()));assert.equal(intent.targets[0].changes[0].after,null);f.r.integrations.apply(intent.id);assert.equal(existsSync(join(f.row().workspaces[0].path,'main.txt')),false);
});

test('actual child exit before rename leaves private temporary bytes without poisoning original intent recovery',async t=>{
 const {spawnSync}=await import('node:child_process');const {readdirSync}=await import('node:fs');
 const f=await two(t,[{'a.txt':'a'},{'b.txt':'b'}]),intent=request(f),target=intent.targets[0];
 const script=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const rename=fs.renameSync;fs.renameSync=(from,to)=>{if(from.includes('/.apply-'))process.exit(17);return rename(from,to);};syncBuiltinESMExports();const {RoomFiles}=await import(${JSON.stringify(new URL(typeof GOD_BUNDLED!=='undefined'&&GOD_BUNDLED?'./room-files-fixture.mjs':'../packages/god-workflow/room/files.mjs',import.meta.url).href)});new RoomFiles(${JSON.stringify({stateDir:f.config.stateDir})}).apply(${JSON.stringify(target.path)},${JSON.stringify(target.changes[0])});`;
 const child=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8'});assert.equal(child.status,17,child.stderr);assert.ok(readdirSync(f.r.workspaces.files.root).some(p=>p.startsWith('.apply-')));assert.equal(existsSync(join(target.path,'a.txt')),false);
 f.r.integrations.recover();f.r.integrations.apply(intent.id);assert.equal(f.w.db.get('roomIntegration',intent.id).state,'completed');assert.equal(readFileSync(join(target.path,'a.txt'),'utf8'),'a');
});

test('rejected coordinator integration batch creates no filesystem or resource side effects',async t=>{
 const f=await two(t,[{'a.txt':'a'},{'b.txt':'b'}]),coord=f.active().find(a=>a.purpose==='coordinate'),before=f.w.db.all('roomIntegration').length;
 await f.finish(coord,f.plan([f.request(),{type:'ask_owner',question:'invalid foreign evidence',evidenceIds:['foreign-evidence'],affectedTaskIds:[]}],coord));
 assert.equal(f.w.db.all('roomIntegration').length,before);assert.equal(existsSync(join(f.row().workspaces[0].path,'a.txt')),false);assert.ok(f.r.tasks(f.id).filter(t=>t.id!=='downstream').every(t=>t.state==='reported'));
});

test('retry waiting for an unknown integration cannot be reassigned through put_task',async t=>{
 const {execFileSync}=await import('node:child_process');const f=await two(t,[{'main.txt':'one'},{'main.txt':'two'}],{directoryRoot:true,setup:f=>{const other=join(f.dir,'other');mkdirSync(other);execFileSync('git',['clone','--quiet',f.repo,other]);f.r.update(f.id,{repositories:[f.repo,other]});}});
 const original=f.writes.find(a=>a.roomTaskId==='write-one'),conflict=request(f);
 const coordinator=async()=>{let a=f.active().find(a=>a.purpose==='coordinate');if(!a){f.w.db.atomic(()=>f.r.append(f.row(),'additional coordination fact','fact-'+f.r.messages(f.id).length));await f.w.schedule(f.id);await f.w.idle();a=f.active().find(a=>a.purpose==='coordinate');}assert.ok(a?.turnId);return a;};
 let coord=await coordinator();await f.finish(coord,f.plan([f.writeTask('independent-result',{memberId:'developer-two'})],coord));let other=f.active().find(a=>a.roomTaskId==='independent-result');assert.ok(other?.turnId);writeFileSync(join(other.cwd,'independent.txt'),'independent');await f.finish(other,f.writeResult(other));
 const candidate=f.candidates().find(c=>c.roomTaskId==='independent-result'),held=f.r.integrations.request(f.row(),[candidate.id],f.r.integrations.basis(f.row()));assert.throws(()=>f.r.integrations.apply(held.id,()=>{throw Error('unconfirmed independent integration');}));
 coord=await coordinator();await f.finish(coord,f.plan([{type:'request_retry',taskId:'write-one',failureEvidenceIds:[conflict.id,'foreign-evidence'],reason:'bad evidence',repairInstructions:'must not adopt'}],coord));assert.equal(f.w.db.get('roomTask','write-one').state,'blocked');assert.equal(f.w.db.get('roomTask','write-one').integrationRepairs,undefined);
 coord=await coordinator();await f.finish(coord,f.plan([{type:'request_retry',taskId:'write-one',failureEvidenceIds:[conflict.id],reason:'resolve conflicting candidates',repairInstructions:'repair against current integration'}],coord));
 const task=f.w.db.get('roomTask','write-one');assert.equal(task.state,'planned');assert.equal(task.activeAttemptId,null);assert.equal(task.repairOfAttemptId,original.id);assert.equal(f.active().some(a=>a.roomTaskId===task.id),false);
 coord=await coordinator();const changes=[{memberId:'developer-two'},{repoIndex:1},{kind:'test'}];
 for(const change of changes)assert.throws(()=>validatePlan(JSON.stringify(f.plan([f.writeTask(task.id,change)],coord)),{delivery:f.row(),attempt:coord,tasks:f.r.tasks(f.id),artifacts:f.w.artifacts(f.id),messages:f.r.messages(f.id),attempts:f.attempts()}),/尚未提交/);
 await f.finish(coord,f.plan([f.writeTask(task.id,{memberId:'developer-two'})],coord));assert.equal(f.w.db.get('roomTask',task.id).memberId,original.memberId);assert.equal(f.w.db.get('roomTask',task.id).repoIndex,original.repoIndex);assert.equal(f.w.db.get('roomTask',task.id).kind,original.purpose);
 // A never-submitted task keeps the original protocol's normal planning freedom.
 coord=await coordinator();await f.finish(coord,f.plan([f.writeTask('unstarted',{dependencies:['write-one']})],coord));coord=await coordinator();await f.finish(coord,f.plan([f.writeTask('unstarted',{memberId:'developer-two',repoIndex:1,kind:'test',dependencies:['write-one']})],coord));
 const unstarted=f.w.db.get('roomTask','unstarted');assert.equal(unstarted.memberId,'developer-two');assert.equal(unstarted.repoIndex,1);assert.equal(unstarted.kind,'test');assert.equal(f.attempts().some(a=>a.roomTaskId===unstarted.id),false);
 f.r.integrations.apply(held.id);await f.w.schedule(f.id);await f.w.idle();const repair=f.active().find(a=>a.roomTaskId==='write-one');assert.ok(repair?.turnId);assert.equal(repair.memberId,original.memberId);assert.equal(repair.repoIndex,original.repoIndex);assert.equal(repair.purpose,original.purpose);assert.equal(repair.sessionId,original.sessionId);assert.equal(readFileSync(join(repair.cwd,'independent.txt'),'utf8'),'independent');
});
