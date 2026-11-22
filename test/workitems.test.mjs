import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync, watch } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Runs } from '../src/runs.mjs';
import { WorkItems } from '../src/workitems.mjs';
import { sourceCli } from '../src/sources/cli.mjs';
import { MeegleSource } from '../src/sources/meegle.mjs';
const source = { id:'github-demo', provider:'github', enabled:true, operatorPaused:false, host:'github.test', account:'actor', profile:'test', container:'org/repo', types:['issue'], cliPath:'/fake/gh', project:'demo', agent:'codex', mode:'write', initialSync:'enqueue', trustedActors:['trusted'], filters:{states:['open']}, pollIntervalSeconds:60, maxPages:2, maxItems:5 };
function fixture(t, changes={}) {
 const dir=mkdtempSync(join(tmpdir(),'workitems-')), project=join(dir,'project'), config={projects:{demo:project},ownerOpenId:'owner',sources:[{...source,...changes}],maxQueuedRuns:5};
 mkdirSync(project);
 const store=new Store(join(dir,'state'),config), messenger={send:async()=>{},card:async()=>{}},runs=new Runs({store,config,messenger,log(){}});
 let facts=[],calls=0; const adapter={authenticate:async()=>({host:source.host,account:source.account}),scan:async()=>({complete:true,items:facts,checkpoint:'next'}),read:async(_s,id)=>facts.find(f=>f.id===id)};
 const g={store,config,runs,messenger,stopped:false,agents:new Map(),submissions:new Map(),collaborations:{observeProject:async()=>{}},project:p=>config.projects[p],diagnostic(){},pending:new Map()};
 const work=new WorkItems({gateway:g,providers:{github:adapter}});g.workitems=work;
 work.dispatch=async()=>{calls++;};
 t.after(()=>{work.close();store.close();rmSync(dir,{recursive:true,force:true});});
 return {store,config,runs,work,adapter,g,set:items=>{facts=items;},calls:()=>calls};
}
const fact=(id='1',version=1,actor='trusted')=>({id,type:'issue',version,state:'open',title:'Fix',body:'body '+version,facts:[{id:'body',actor,version,kind:'body',text:'body '+version}]});
test('scan atomically stores revisions and checkpoint, deduplicates and authorizes changed facts',async t=>{
 const f=fixture(t);f.set([fact()]);await f.work.scan(source.id);assert.equal(f.store.workItemRecords().length,1);assert.equal(f.store.workRevisions().length,1);
 await f.work.scan(source.id);assert.equal(f.store.workRevisions().length,1);
 f.set([fact('1',2,'untrusted')]);await f.work.scan(source.id);assert.equal(f.store.workRevisions().length,2);assert.equal(f.store.workRevisions().at(-1).eligible,false);
 assert.equal(f.store.sourceBinding(source.id).checkpoint,'next');
});
test('baseline, empty and incomplete scans do not execute or advance partial facts',async t=>{
 const f=fixture(t,{initialSync:'baseline'});await f.work.scan(source.id);assert.equal(f.store.sourceBinding(source.id).initialized,true);
 f.set([fact()]);await f.work.scan(source.id);assert.equal(f.store.workRevisions()[0].eligible,true); // First completed empty scan established the baseline.
 const before=f.store.sourceBinding(source.id).checkpoint;
 f.adapter.scan=async()=>({complete:false,items:[fact('2')],checkpoint:'skip'});await f.work.scan(source.id);
 assert.equal(f.store.sourceBinding(source.id).checkpoint,before);assert.equal(f.store.workItemRecords().length,1);
});
test('initial baseline and duplicate content versions never enqueue old content',async t=>{
 const f=fixture(t,{initialSync:'baseline'});f.set([fact()]);await f.work.scan(source.id);assert.equal(f.store.workRevisions()[0].eligible,false);
 const same=fact();same.version=4;same.facts[0].version=4;f.set([same]);await f.work.scan(source.id);assert.equal(f.store.workRevisions().length,1);
 f.set([fact('1',2)]);await f.work.scan(source.id);assert.equal(f.store.workRevisions().length,1);
});
test('scan validates every fact atomically and stops on unavailable auth or absent adapter',async t=>{
 const f=fixture(t);f.set([fact(),{...fact('2'),facts:[{id:'bad',text:'x'}]}]);await f.work.scan(source.id);
 assert.equal(f.store.workItemRecords().length,0);assert.equal(f.store.sourceBinding(source.id).initialized,false);
 delete f.work.providers.github;await f.work.scan(source.id);assert.ok(f.store.sourceBinding(source.id).scanUnavailable);
 f.work.providers.github=f.adapter;f.adapter.authenticate=async()=>({host:source.host,account:'another'});await f.work.scan(source.id);
 assert.equal(f.store.sourceBinding(source.id).authGeneration,2);await f.work.scan(source.id);assert.equal(f.store.sourceBinding(source.id).authGeneration,2);
});
function native(f) {
 delete f.work.dispatch;
 let calls=0,count=0;
 const agent={id:'codex',available:true,capabilities:{inspect:true},create:async(cwd)=>({id:`s${++count}`,cwd}),resume:async id=>({id,cwd:f.config.projects.demo,status:{type:'idle'}}),start:async(id,_input,accepted)=>{calls++;accepted('turn-'+id);return {id:'turn-'+id};},interruptAndWait:async()=>{throw new Error('unknown');}};
 f.g.agents.set('codex',agent);f.g.activeTurn=()=>undefined;
 f.g.submitTurn=async(id,operation,_publication,run)=>operation(turnId=>f.store.atomic(()=>{f.runs.accepted(run.id,id,turnId);f.work.accepted(run,id,turnId);}));
 return {agent,calls:()=>calls};
}
async function discover(f,items=[fact()]) { f.set(items);await f.work.scan(source.id);const item=f.store.workItemRecords().at(-1);await f.work.dispatch(item.id);await new Promise(resolve=>setTimeout(resolve,20));return f.store.workItem(item.id); }
test('native attempt is uniquely owned, precise late events do not settle and completion releases project',async t=>{
 const f=fixture(t),n=native(f),item=await discover(f),a=f.store.workAttempt(item.activeAttemptId);
 assert.equal(n.calls(),1);assert.equal(f.work.active(a.sessionId),true);assert.equal(f.runs.projectOwner('demo').ownerKind,'workitem');
 assert.throws(()=>f.store.bind('dm',a.sessionId),/协作/);
 await f.work.handleEvent(n.agent,{type:'completed',sessionId:a.sessionId,runId:'wrong',status:'completed'});assert.equal(f.store.workAttempt(a.id).active,true);
 f.set([fact('1',2)]);await f.work.scan(source.id);await f.work.dispatch(item.id);assert.equal(n.calls(),1);
 await f.work.handleEvent(n.agent,{type:'message',sessionId:a.sessionId,runId:a.turnId,text:'done'});
 await f.work.handleEvent(n.agent,{type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'completed'});
 assert.equal(f.runs.projectOwner('demo'),undefined);assert.equal(f.store.workItem(item.id).externalState,'open');
 await f.work.dispatch(item.id);await f.work.idle();assert.equal(n.calls(),2);
 await f.work.handleEvent(n.agent,{type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'completed'});assert.equal(f.store.workAttempt(f.store.workItem(item.id).activeAttemptId).active,true);
});
test('unknown blocks later revisions and policy stop does not release its project',async t=>{
 const f=fixture(t),n=native(f),item=await discover(f),a=f.store.workAttempt(item.activeAttemptId);
 await f.work.stop(item.id);assert.equal(f.store.workAttempt(a.id).state,'unknown');assert.ok(f.runs.projectOwner('demo'));
 f.set([fact('1',2)]);await f.work.scan(source.id);await f.work.dispatch(item.id);assert.equal(n.calls(),1);
 f.work.configure([{...source,mode:'inspect'}]);await f.work.idle();assert.ok(f.runs.projectOwner('demo'));assert.equal(n.calls(),1);
});
test('restart keeps unsubmitted queued attempts and unattempted revisions awaiting owner',async t=>{
 const f=fixture(t);native(f);f.set([fact()]);await f.work.scan(source.id);f.work.recover();
 let item=f.store.workItemRecords()[0];assert.equal(item.state,'awaiting_resume');await f.work.dispatch(item.id);assert.equal(f.store.workAttempts().length,0);
 await f.work.resume(item.id,item.revision);await f.work.idle();assert.equal(f.store.workAttempts().length,1);
});
test('configuration ABA invalidates old queued attempt and old recovery generation',async t=>{
 const f=fixture(t);native(f);const blocker=f.runs.create({source:'chat',project:'demo',backend:'codex',state:'unknown'});f.runs.slots.add(blocker.id);
 const item=await discover(f);const a=f.store.workAttempt(item.activeAttemptId);assert.equal(a.state,'queued');
 f.work.recover();f.work.configure([{...source,operatorPaused:true}]);f.work.configure([source]);await f.work.idle();
 assert.equal(f.store.sourceBinding(source.id).policyRevision,3);assert.equal(f.store.workAttempt(a.id).active,false);
 const current=f.store.workItem(item.id);await assert.rejects(f.work.resume(current.id,current.revision),/变化|恢复/);
});
test('backpressure is a scan status and leaves active policy and attempt intact',async t=>{
 const f=fixture(t,{maxItems:1}),n=native(f),item=await discover(f);const policy=f.work.source(source.id).policyRevision;
 f.set([fact(),fact('2')]);await f.work.scan(source.id);assert.equal(f.work.source(source.id).scanBackpressured,true);assert.equal(f.work.source(source.id).policyRevision,policy);assert.equal(n.calls(),1);
 const a=f.work.attempt(item.activeAttemptId);await f.work.handleEvent(n.agent,{type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'completed'});
 f.set([]);await f.work.scan(source.id);assert.equal(f.work.source(source.id).scanBackpressured,false);
});
test('read by id before launch rejects objects leaving the matching set',async t=>{
 const f=fixture(t),n=native(f);f.set([fact()]);await f.work.scan(source.id);f.set([]);
 await f.work.dispatch(f.store.workItemRecords()[0].id);await f.work.idle();assert.equal(n.calls(),0);assert.equal(f.store.workItemRecords()[0].state,'cancelled');
});
test('inspect uses capability, has no project ticket, and cannot become write in place',async t=>{
 const f=fixture(t,{mode:'inspect'}),n=native(f);const item=await discover(f);assert.equal(f.runs.projectOwner('demo'),undefined);
 const a=f.work.attempt(item.activeAttemptId);assert.equal(f.store.threadMode(a.sessionId),'inspect');f.work.configure([source]);await f.work.idle();assert.equal(f.store.threadMode(a.sessionId),'inspect');
});
test('manual source pause remains paused on reconstruction and scan status never changes policy',async t=>{
 const f=fixture(t);const before=f.work.source(source.id);f.work.pauseSource(before.id,before.revision,true);
 const restarted=new WorkItems({gateway:f.g,providers:{github:f.adapter}});assert.equal(restarted.source(source.id).config.operatorPaused,true);assert.equal(restarted.source(source.id).policyRevision,2);restarted.close();
});
test('source mutation while scan is in flight cannot commit stale facts or checkpoint',async t=>{
 const f=fixture(t);let release;f.adapter.scan=()=>new Promise(resolve=>{release=resolve;});
 const scan=f.work.scan(source.id);await new Promise(resolve=>setImmediate(resolve));f.work.configure([{...source,enabled:false}]);release({complete:true,items:[fact()],checkpoint:'stale'});await scan;
 assert.equal(f.store.workItemRecords().length,0);assert.equal(f.work.source(source.id).checkpoint,undefined);
});
test('persistent unique active attempt and revision CAS reject stale writers',t=>{
 const f=fixture(t);f.store.saveWorkItem({id:'item',activeAttemptId:'a'});const a=f.store.saveWorkAttempt({id:'a',itemId:'item',active:true});
 assert.throws(()=>f.store.saveWorkAttempt({id:'b',itemId:'item',active:true}),/UNIQUE/);
 f.store.saveWorkAttempt({...a,state:'queued'},a.revision);assert.throws(()=>f.store.saveWorkAttempt({...a,state:'running'},a.revision),/已变化/);
});

test('two real processes preserve discovered revisions and call no model before owner recovery',t=>{
 const dir=mkdtempSync(join(tmpdir(),'workitem-process-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const script=fileURLToPath(new URL('./fixtures/workitems-restart.mjs',import.meta.url));
 const run=phase=>{const result=spawnSync(process.execPath,[script,dir,phase],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout.trim());};
 assert.deepEqual(run('seed'),{calls:0,items:1});assert.deepEqual(run('resume'),{before:0,after:1,attempts:1,session:'new-session'});
});
test('poll tick automatically schedules configured trusted work without a manual execute option',async t=>{
 const f=fixture(t),n=native(f);f.set([fact()]);await f.work.tick();await f.work.idle();assert.equal(n.calls(),1);
 await f.work.tick();await f.work.idle();assert.equal(n.calls(),1);
});
test('unknown future schema refuses opening even when configured sources are empty',t=>{
 const f=fixture(t);f.store.db.prepare("UPDATE metadata SET value='999' WHERE key='workitem_schema'").run();
 assert.throws(()=>new Store(join(f.store.dir),f.config),/工作项状态版本/);
});
test('a returned old read session cannot be upgraded to a write workitem session',t=>{
 const f=fixture(t);f.store.markReadThread('old-read');f.store.markInspectThread('old-inspect');
 for(const id of ['old-read','old-inspect']) {assert.throws(()=>f.store.addWorkSession(id,'new-attempt','write'),/权限不匹配/);assert.equal(f.store.workSession(id),undefined);}
});
test('changing a source project never moves an unknown attempt ticket to the new binding',async t=>{
 const f=fixture(t),n=native(f),item=await discover(f);f.config.projects.other=f.config.projects.demo+'/other';
 f.work.configure([{...source,project:'other'}]);await f.work.idle();f.set([fact('1',2)]);await f.work.scan(source.id);
 assert.equal(f.store.workItem(item.id).project,'demo');assert.equal(f.runs.projectOwner('demo').ownerId,item.id);
 assert.equal(f.store.workItemRecords().length,2);assert.equal(f.store.workItemRecords().find(i=>i.id!==item.id).project,'other');assert.equal(n.calls(),1);
});
test('same upstream timestamp permits distinct semantic revisions; old seen snapshots never roll latest back',async t=>{
 const f=fixture(t),a=fact(),b={...fact('1',2),version:1};f.set([a]);await f.work.scan(source.id);f.set([b]);await f.work.scan(source.id);
 assert.equal(f.store.workRevisions().length,2);const latest=f.store.workItemRecords()[0].latestRevisionId;
 f.set([a]);await f.work.scan(source.id);assert.equal(f.store.workItemRecords()[0].latestRevisionId,latest);
});
test('shutdown holds queued work for explicit recovery instead of consuming its revision',async t=>{
 const f=fixture(t),n=native(f),blocker=f.runs.create({source:'chat',project:'demo',backend:'codex',state:'unknown'});f.runs.slots.add(blocker.id);
 const item=await discover(f);f.g.stopped=true;f.runs.close();f.work.close();await f.work.idle();
 assert.equal(f.store.workAttempt(item.activeAttemptId).state,'awaiting_resume');assert.equal(f.store.workItem(item.id).processedRevisionId,undefined);assert.equal(n.calls(),0);
});
test('dispatch persistence failure leaves no orphan active attempt, ticket or run',async t=>{
 const f=fixture(t),n=native(f);f.set([fact()]);await f.work.scan(source.id);const item=f.store.workItemRecords()[0],create=f.store.createRun.bind(f.store);let once=true;
 f.store.createRun=row=>{if(once){once=false;throw new Error('injected run create');}return create(row);};
 await assert.rejects(f.work.dispatch(item.id),/injected/);assert.equal(f.store.workAttempts().length,0);assert.equal(f.store.workItem(item.id).projectTicket,undefined);assert.equal(f.store.runRecords().length,0);
 await f.work.dispatch(item.id);await f.work.idle();assert.equal(n.calls(),1);
});
test('old authentication response cannot invalidate a newly configured binding',async t=>{
 const f=fixture(t);let release;f.adapter.authenticate=()=>new Promise(resolve=>{release=resolve;});const scan=f.work.scan(source.id);
 await new Promise(resolve=>setImmediate(resolve));f.work.configure([{...source,account:'new-actor'}]);release({host:source.host,account:'wrong-old'});await scan;
 assert.equal(f.work.source(source.id).authGeneration,2);assert.equal(f.work.source(source.id).authConflict,false);assert.equal(f.work.source(source.id).scanUnavailable,null);
});
test('unknown execution expires source text and snapshots while keeping exact reconciliation and project guards',async t=>{
 const f=fixture(t),n=native(f),item=await discover(f),a=f.work.attempt(item.activeAttemptId);await f.work.stop(item.id);
 const revision=f.store.workRevisions(item.id)[0];f.store.db.prepare('UPDATE work_revisions SET data=? WHERE id=?').run(JSON.stringify({...revision,expiresAt:0}),revision.id);f.store.updateRun(a.runId,{startedAt:0,expiresAt:0,result:'old output',changes:'old workspace text'});
 f.work.prune();assert.equal(f.store.workRevisions(item.id)[0].fact,undefined);assert.equal(f.work.attempt(a.id).baseline,null);assert.equal(f.store.runRecord(a.runId).result,undefined);assert.equal(f.work.attempt(a.id).turnId,a.turnId);assert.equal(f.work.attempt(a.id).active,true);assert.ok(f.runs.projectOwner('demo'));
 f.set([fact()]);await f.work.scan(source.id);await f.work.dispatch(item.id);assert.equal(n.calls(),1);
 n.agent.read=async()=>({id:a.sessionId,cwd:f.config.projects.demo,turns:[{id:a.turnId,status:'completed'}]});await f.work.reconcile(item.id);assert.equal(f.work.attempt(a.id).active,false);assert.equal(f.runs.projectOwner('demo'),undefined);assert.equal(n.calls(),1);
});
test('policy requeued attempt survives restart recovery while old attempt and old recovery cards stay invalid',async t=>{
 const f=fixture(t),n=native(f),blocker=f.runs.create({source:'chat',project:'demo',backend:'codex',state:'unknown'});f.runs.slots.add(blocker.id);
 const initial=await discover(f),old=f.work.attempt(initial.activeAttemptId),before=f.work.source(source.id);
 f.work.pauseSource(before.id,before.revision,true);const paused=f.work.source(source.id);f.work.pauseSource(paused.id,paused.revision,false);await f.work.idle();
 await f.work.scan(source.id);await f.work.dispatch(initial.id);
 const requeued=f.work.attempt(f.work.item(initial.id).activeAttemptId);assert.notEqual(requeued.id,old.id);assert.equal(requeued.policyRevision,3);assert.equal(f.work.attempt(old.id).active,false);assert.equal(n.calls(),0);
 f.g.stopped=true;f.runs.close();f.work.close();await f.work.idle();
 const store=new Store(f.store.dir,f.config),runs=new Runs({store,config:f.config,messenger:f.g.messenger,log(){}}),g={...f.g,store,runs,stopped:false};
 const work=new WorkItems({gateway:g,providers:{github:f.adapter}});g.workitems=work;
 g.submitTurn=async(id,operation,_publication,run)=>operation(turnId=>store.atomic(()=>{runs.accepted(run.id,id,turnId);work.accepted(run,id,turnId);}));
 t.after(()=>{work.close();store.close();});runs.recover();work.recover();
 const held=work.item(initial.id);assert.equal(held.state,'awaiting_resume');assert.equal(held.policyRevision,requeued.policyRevision);assert.equal(held.bindingRevision,requeued.bindingRevision);assert.equal(held.authGeneration,requeued.authGeneration);
 assert.equal(work.valid(work.attempt(old.id),true),false);await assert.rejects(work.resume(initial.id,initial.revision),/状态已变化/);
 await work.scan(source.id);await work.dispatch(initial.id);assert.equal(n.calls(),0);
 store.updateRun(blocker.id,{executionEnded:true});runs.finish(blocker.id,'completed');
 const current=work.item(initial.id);await work.resume(current.id,current.revision);await work.idle();assert.equal(n.calls(),1);assert.notEqual(work.item(initial.id).activeAttemptId,requeued.id);assert.equal(work.attempt(old.id).active,false);
});
test('a strictly newer upstream order can restore earlier content as a new occurrence and execute it once',async t=>{
 const f=fixture(t),n=native(f),original=fact(),first=await discover(f,[original]);
 const complete=async()=>{const a=f.work.attempt(f.work.item(first.id).activeAttemptId);await f.work.handleEvent(n.agent,{type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'completed'});};
 const firstRevision=first.latestRevisionId;await complete();
 f.set([fact('1',2)]);await f.work.scan(source.id);await f.work.dispatch(first.id);await f.work.idle();assert.equal(n.calls(),2);await complete();
 const restored={...original,version:3,facts:original.facts.map(f=>({...f,version:3}))};f.set([restored]);await f.work.scan(source.id);
 const current=f.work.item(first.id),revisions=f.store.workRevisions(first.id);assert.equal(revisions.length,3);assert.notEqual(current.latestRevisionId,firstRevision);assert.equal(revisions.at(-1).digest,revisions[0].digest);assert.equal(revisions.at(-1).fact.body,original.body);
 await f.work.dispatch(first.id);await f.work.idle();assert.equal(n.calls(),3);await complete();
 await f.work.scan(source.id);f.set([original]);await f.work.scan(source.id);await f.work.dispatch(first.id);assert.equal(n.calls(),3);assert.equal(f.store.workRevisions(first.id).length,3);assert.equal(f.work.item(first.id).latestRevisionId,current.latestRevisionId);
});
test('occurrence index migration preserves draft rows and uniquely constrains each content occurrence',async t=>{
 const f=fixture(t);f.set([fact()]);await f.work.scan(source.id);const row=f.store.workRevisions()[0],{occurrence,...legacy}=row;
 f.store.db.prepare('UPDATE work_revisions SET data=? WHERE id=?').run(JSON.stringify(legacy),row.id);
 f.store.db.exec("DROP INDEX work_content;CREATE UNIQUE INDEX work_content ON work_revisions(item_id,json_extract(data,'$.digest'))");
 const reopened=new Store(f.store.dir,f.config);
 try {
  assert.equal(reopened.workRevisions()[0].id,row.id);assert.equal(reopened.workRevisions()[0].fact.body,row.fact.body);assert.match(reopened.db.prepare("SELECT sql FROM sqlite_master WHERE name='work_content'").get().sql,/occurrence/);
  assert.throws(()=>reopened.addWorkRevision({...legacy,id:'duplicate-first',occurrence:0}),/UNIQUE/);
  reopened.addWorkRevision({...legacy,id:'next-occurrence',occurrence:1});assert.throws(()=>reopened.addWorkRevision({...legacy,id:'duplicate-next',occurrence:1}),/UNIQUE/);
 }finally{reopened.close();}
 const again=new Store(f.store.dir,f.config);try{assert.equal(again.workRevisions().length,2);}finally{again.close();}
});
test('failed occurrence index migration restores the previous index and source facts atomically',async t=>{
 const f=fixture(t);f.set([fact()]);await f.work.scan(source.id);const before=f.store.workRevisions();
 f.store.db.exec("DROP INDEX work_content;CREATE UNIQUE INDEX work_content ON work_revisions(item_id,json_extract(data,'$.digest'));CREATE TRIGGER fail_occurrence_migration BEFORE INSERT ON metadata WHEN NEW.key='workitem_schema' BEGIN SELECT RAISE(ABORT,'injected occurrence migration'); END;");
 assert.throws(()=>new Store(f.store.dir,f.config),/injected occurrence migration/);assert.deepEqual(f.store.workRevisions(),before);assert.doesNotMatch(f.store.db.prepare("SELECT sql FROM sqlite_master WHERE name='work_content'").get().sql,/occurrence/);
});
test('expired body authors cannot authorize untrusted, own or state-only updates while new trusted facts still execute',async t=>{
 for(const kind of ['untrusted-comment','own-comment','state-only','trusted-comment','trusted-body'])await t.test(kind,async t=>{
  const f=fixture(t,{filters:{states:['open','triaged']}}),n=native(f),original=fact(),item=await discover(f,[original]),a=f.work.attempt(item.activeAttemptId);
  await f.work.handleEvent(n.agent,{type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'completed'});
  const revision=f.store.workRevisions(item.id)[0];f.store.db.prepare('UPDATE work_revisions SET data=? WHERE id=?').run(JSON.stringify({...revision,expiresAt:0}),revision.id);f.work.prune();assert.equal(f.store.workRevisions(item.id)[0].fact,undefined);
  const next={...original,version:2,facts:original.facts.map(row=>({...row}))};
  if(kind==='state-only')next.state='triaged';
  else if(kind==='trusted-body'){next.body='trusted body changed';next.facts[0]={...next.facts[0],version:2,text:next.body};}
  else next.facts.push({id:'comment',kind:'comment',version:2,actor:kind==='untrusted-comment'?'untrusted':'trusted',text:'new comment',...(kind==='own-comment'?{own:true}:{})});
  f.set([next]);await f.work.scan(source.id);const latest=f.store.workRevisions(item.id).at(-1),trusted=kind==='trusted-comment' || kind==='trusted-body';
  assert.equal(latest.eligible,trusted);assert.deepEqual(latest.triggerActors,kind==='untrusted-comment'?['untrusted']:trusted?['trusted']:[]);
  await f.work.dispatch(item.id);await f.work.idle();assert.equal(n.calls(),trusted?2:1);
  const summary=f.store.workRevisions(item.id)[0].factEvidence;assert.ok(Array.isArray(summary));assert.equal(summary[0].id,'body');assert.equal(summary[0].actor,'trusted');assert.ok(!JSON.stringify(summary).includes(original.body));assert.ok(summary.every(row=>!Object.hasOwn(row,'text')));
 });
});
test('expired legacy rows without fact comparison evidence establish a baseline without trusting existing authors',async t=>{
 const f=fixture(t),n=native(f);f.set([fact()]);await f.work.scan(source.id);const item=f.store.workItemRecords()[0],row=f.store.workRevisions(item.id)[0];
 const {fact:removed,factEvidence:missing,...metadata}=row;f.store.db.prepare('UPDATE work_revisions SET data=? WHERE id=?').run(JSON.stringify({...metadata,expiresAt:0}),row.id);
 const next={...fact(),version:2,facts:[...fact().facts,{id:'new-comment',kind:'comment',actor:'trusted',version:2,text:'not provably new without history'}]};
 f.set([next]);await f.work.scan(source.id);let latest=f.store.workRevisions(item.id).at(-1);assert.equal(latest.eligible,false);assert.deepEqual(latest.triggerActors,[]);await f.work.dispatch(item.id);assert.equal(n.calls(),0);
 const changed={...next,version:3,body:'new trusted body',facts:[{...next.facts[0],version:3,text:'new trusted body'},next.facts[1]]};
 f.set([changed]);await f.work.scan(source.id);latest=f.store.workRevisions(item.id).at(-1);assert.equal(latest.eligible,true);await f.work.dispatch(item.id);await f.work.idle();assert.equal(n.calls(),1);
});
test('source context guard blocks before session creation and rechecks immediately before submission',async t=>{
 for(const failAt of [1,2]){const f=fixture(t),n=native(f);let checks=0;f.adapter.validateContext=async()=>{if(++checks===failAt)throw Object.assign(new Error('incomplete'),{code:'evidence_incomplete'});};const item=await discover(f);await f.work.idle();assert.equal(n.calls(),0);assert.equal(f.work.attempt(item.activeAttemptId).state,'failed');assert.match(f.work.attempt(item.activeAttemptId).reason,/证据不完整/);assert.equal(checks,failAt);}
});
test('identity change discovered within provider scan invalidates auth generation',async t=>{const f=fixture(t);f.adapter.scan=async()=>{throw Object.assign(new Error('changed'),{code:'identity_changed'});};await f.work.scan(source.id);assert.equal(f.work.source(source.id).authGeneration,2);assert.equal(f.work.source(source.id).authConflict,true);assert.equal(f.store.workItemRecords().length,0);});
test('identity conflict from a stale scan does not invalidate a new binding',async t=>{const f=fixture(t);let reject;f.adapter.scan=()=>new Promise((_resolve,r)=>{reject=r;});const scan=f.work.scan(source.id);await new Promise(resolve=>setImmediate(resolve));f.work.configure([{...source,profile:'new-profile'}]);const generation=f.work.source(source.id).authGeneration;reject(Object.assign(new Error('changed'),{code:'identity_changed'}));await scan;assert.equal(f.work.source(source.id).authGeneration,generation);assert.equal(f.work.source(source.id).authConflict,false);});
test('execution read identity conflict invalidates the attempt generation and cannot be reused after identity ABA',async t=>{const f=fixture(t),n=native(f);f.set([fact()]);await f.work.scan(source.id);f.adapter.read=async()=>{throw Object.assign(new Error('changed'),{code:'identity_changed'});};const id=f.store.workItemRecords()[0].id;await f.work.dispatch(id);await f.work.idle();const item=f.work.item(id),attempt=f.work.attempt(item.activeAttemptId);assert.equal(n.calls(),0);assert.equal(f.work.source(source.id).authGeneration,2);assert.equal(f.work.source(source.id).authConflict,true);f.work.configure([{...source,profile:'other'}]);f.work.configure([source]);assert.ok(f.work.source(source.id).authGeneration>attempt.authGeneration);assert.equal(f.work.valid(attempt),false);});
test('missing legacy business digest conservatively establishes comparison evidence before new trusted changes',async t=>{
 const f=fixture(t,{initialSync:'baseline'});f.set([fact()]);await f.work.scan(source.id);const old=fact();old.facts[0].businessKey='body-key';old.facts[0].actor='trusted';f.set([old]);await f.work.scan(source.id);assert.equal(f.store.workRevisions().at(-1).eligible,false);
 const changed={...old,version:2,body:'new requirement',facts:[{...old.facts[0],text:'new requirement',businessKey:'new-key'}]};f.set([changed]);await f.work.scan(source.id);assert.equal(f.store.workRevisions().at(-1).eligible,true);
});
function waitForFinalContext(f) {
 let entered,release,checks=0;const reached=new Promise(resolve=>{entered=resolve;});const blocked=new Promise(resolve=>{release=resolve;});
 f.adapter.validateContext=async()=>{if(++checks===2){entered();await blocked;}};return {reached,release};
}
const keyedFact=(version=1,actor='trusted',own=false)=>{const row=fact('1',version,actor);row.facts[0]={...row.facts[0],businessKey:'body '+version,own};return row;};
async function waitForAttempt(f,itemId) {await f.work.dispatch(itemId);await f.work.idle();return f.work.attempt(f.work.item(itemId).activeAttemptId);}
test('final async context fence rejects a newly observed business revision or closed state before native submit',async t=>{
 for(const close of [false,true]){const f=fixture(t),n=native(f),gate=waitForFinalContext(f);f.set([keyedFact()]);await f.work.scan(source.id);const item=f.store.workItemRecords()[0];await f.work.dispatch(item.id);await gate.reached;const oldId=f.work.item(item.id).activeAttemptId,next=close?{...keyedFact(),state:'closed'}:keyedFact(2);f.set([next]);await f.work.scan(source.id);const latest=f.work.item(item.id).latestRevisionId;gate.release();await f.work.idle();assert.equal(n.calls(),0);assert.equal(f.work.attempt(oldId).submitted,false);assert.equal(f.work.attempt(oldId).active,false);assert.notEqual(f.work.item(item.id).processedRevisionId,latest);assert.equal(f.runs.projectOwner('demo'),undefined);
 if(!close){await waitForAttempt(f,item.id);assert.equal(n.calls(),1);assert.equal(f.work.attempt(f.work.item(item.id).activeAttemptId).sourceRevision,latest);}
 }
});
test('final async context fence rejects same-business actor/own changes without consuming the pending request',async t=>{
 for(const change of ['actor','own','context']){const f=fixture(t),n=native(f),gate=waitForFinalContext(f);f.set([keyedFact()]);await f.work.scan(source.id);const item=f.store.workItemRecords()[0],revision=item.latestRevisionId;await f.work.dispatch(item.id);await gate.reached;const oldId=f.work.item(item.id).activeAttemptId,next=keyedFact(1,change==='actor'?'untrusted':'trusted',change==='own');if(change==='context')next.context={reviewLocations:[],reviewStates:[{id:'review',state:'APPROVED'}]};
 f.set([next]);await f.work.scan(source.id);assert.equal(f.work.item(item.id).latestRevisionId,revision);gate.release();await f.work.idle();assert.equal(n.calls(),0);assert.equal(f.work.attempt(oldId).active,false);assert.notEqual(f.work.item(item.id).processedRevisionId,revision);assert.equal(f.runs.projectOwner('demo'),undefined);
 if(change==='context'){await waitForAttempt(f,item.id);assert.equal(n.calls(),1);}else{const attempts=f.store.workAttempts().length;await f.work.dispatch(item.id);await f.work.idle();assert.equal(n.calls(),0);assert.equal(f.store.workAttempts().length,attempts);f.set([keyedFact()]);await f.work.scan(source.id);await waitForAttempt(f,item.id);assert.equal(n.calls(),1);}
 }
});
test('queued expiry plus proof refresh never revives the original revision at launch',async t=>{
 const f=fixture(t),n=native(f);f.config.maxConcurrentPerAgent=1;let reads=0;const read=f.adapter.read;f.adapter.read=async(...args)=>{reads++;return read(...args);};f.set([keyedFact()]);await f.work.scan(source.id);const item=f.store.workItemRecords()[0],blocker=f.runs.create({source:'chat',project:'demo',backend:'codex',access:'inspect',target:f.store.target('owner')});f.runs.slots.add(blocker.id);f.store.updateRun(blocker.id,{state:'running'});await f.work.dispatch(item.id);const oldId=f.work.item(item.id).activeAttemptId,revision=f.store.workRevisions()[0];assert.equal(f.runs.queue.length,1);f.store.db.prepare('UPDATE work_revisions SET data=? WHERE id=?').run(JSON.stringify({...revision,expiresAt:0}),revision.id);f.work.prune();const refreshed=keyedFact();refreshed.context={reviewLocations:[],reviewStates:[{id:'review',state:'APPROVED'}]};f.set([refreshed]);await f.work.scan(source.id);f.runs.finish(blocker.id,'completed');await f.work.idle();assert.equal(n.calls(),0);assert.equal(f.work.attempt(oldId).active,false);assert.equal(f.work.attempt(oldId).state,'cancelled');assert.equal(f.runs.projectOwner('demo'),undefined);assert.equal(f.store.workRevisions()[0].fact,undefined);assert.equal(f.store.workRevisions()[0].expiresAt,0);assert.equal(reads,0);
});
test('expiry during the final async context check ends only the known unsubmitted preparation',async t=>{
 for(const prune of [false,true]){const f=fixture(t),n=native(f),gate=waitForFinalContext(f);f.set([keyedFact()]);await f.work.scan(source.id);const item=f.store.workItemRecords()[0];await f.work.dispatch(item.id);await gate.reached;const oldId=f.work.item(item.id).activeAttemptId,revision=f.store.workRevisions()[0];f.store.db.prepare('UPDATE work_revisions SET data=? WHERE id=?').run(JSON.stringify({...revision,expiresAt:0}),revision.id);if(prune)f.work.prune();gate.release();await f.work.idle();assert.equal(n.calls(),0);assert.equal(f.work.attempt(oldId).active,false);assert.equal(f.work.attempt(oldId).state,'cancelled');assert.equal(f.work.attempt(oldId).submitted,false);assert.equal(f.runs.projectOwner('demo'),undefined);assert.equal(f.runs.slots.size,0);assert.equal(f.store.runRecord(f.work.attempt(oldId).runId).executionEnded,true);}
});

test('preparation rejection never replays submitted or unknown turns and expiry preserves exact reconciliation',async t=>{
 const f=fixture(t),n=native(f),item=await discover(f,[keyedFact()]),a=f.work.attempt(item.activeAttemptId);assert.equal(n.calls(),1);assert.equal(f.work.rejectPreparation(a.id,'expired'),false);await f.work.launch(a.id);assert.equal(n.calls(),1);assert.equal(f.work.attempt(a.id).state,'running');assert.equal(f.work.attempt(a.id).sessionId,a.sessionId);await f.work.stop(item.id);assert.equal(f.work.attempt(a.id).state,'unknown');assert.equal(f.work.rejectPreparation(a.id,'proof_changed'),false);await f.work.launch(a.id);assert.equal(n.calls(),1);
 const revision=f.store.workRevisions()[0];f.store.db.prepare('UPDATE work_revisions SET data=? WHERE id=?').run(JSON.stringify({...revision,expiresAt:0}),revision.id);f.work.prune();const next=keyedFact();next.context={reviewLocations:[],reviewStates:[{id:'r',state:'APPROVED'}]};f.set([next]);await f.work.scan(source.id);await f.work.dispatch(item.id);assert.equal(n.calls(),1);assert.equal(f.work.attempt(a.id).active,true);assert.ok(f.runs.projectOwner('demo'));n.agent.read=async()=>({id:a.sessionId,cwd:f.config.projects.demo,turns:[{id:a.turnId,status:'completed'}]});await f.work.reconcile(item.id);assert.equal(f.work.attempt(a.id).active,false);assert.equal(f.runs.projectOwner('demo'),undefined);assert.equal(n.calls(),1);
});

async function actionFixture(t,changes={}) {
 const f=fixture(t,changes);if(changes.provider)f.work.providers[changes.provider]=f.adapter;if(changes.host)f.adapter.authenticate=async()=>({host:changes.host,account:source.account});f.set([fact()]);await f.work.scan(source.id);const item=f.store.workItemRecords()[0],revision=f.store.workRevisions(item.id)[0];
 const snapshot=(await import('../src/workspace.mjs')).workspaceSnapshot(f.g.project('demo'));
 const attempt=f.store.saveWorkAttempt({id:'finished-attempt',itemId:item.id,sourceId:source.id,sourceRevision:revision.id,bindingRevision:1,policyRevision:1,authGeneration:1,mode:'write',active:false,state:'completed',runId:'finished-run',inputEvidence:{sourceRevision:revision.id,businessDigest:revision.businessDigest??revision.digest,contextDigest:(await import('node:crypto')).createHash('sha256').update(JSON.stringify(revision.fact,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v)).digest('hex')}});
 f.store.createRun({id:'finished-run',project:'demo',source:'workitem',workItemId:item.id,attemptId:attempt.id,state:'completed',executionEnded:true,result:'Verified report',snapshotId:snapshot.id,startedAt:Date.now()});
 let writes=0;
 f.adapter.availableActions=async()=>['comment','close'];
 f.adapter.performAction=async(_s,a)=>{writes++;return {state:'delivered',remoteId:'remote-'+a.id,author:source.account,payloadHash:a.payloadHash,verified:true};};
 f.adapter.reconcileAction=async(_s,a)=>({state:'delivered',remoteId:a.remoteId,author:source.account,payloadHash:a.payloadHash,verified:true});
 return {...f,item,attempt,writes:()=>writes};
}
test('platform preview is zero-write, edit invalidates old revision, and concurrent confirmation sends once',async t=>{
 const f=await actionFixture(t),d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'original'}]);assert.equal(f.writes(),0);
 const edited=await f.work.editAction(d.id,d.revision,[{kind:'comment',body:'edited'}]);
 await assert.rejects(f.work.confirmAction(d.id,d.revision),/变化|失效/);
 const results=await Promise.allSettled([f.work.confirmAction(edited.id,edited.revision),f.work.confirmAction(edited.id,edited.revision)]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(f.writes(),1);
 assert.match(f.store.externalActions().find(a=>a.state==='delivered').payload.body,/edited/);
});
test('unknown platform action persistently blocks new drafts and source aliases for only the same canonical object',async t=>{
 const f=await actionFixture(t);f.adapter.performAction=async()=>{throw Object.assign(new Error('opaque failure'),{code:'exit'});};
 const d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'report'}]);await f.work.confirmAction(d.id,d.revision);
 assert.equal(f.store.externalActions()[0].state,'unknown');
 const next=await f.work.previewAction(f.item.id,'finished-run',[{kind:'close'}]);await assert.rejects(f.work.confirmAction(next.id,next.revision),/未知|核实/);
 assert.equal(f.work.remoteObjectKey({...source,container:'ORG/REPO',id:'new-source',account:'new-account',profile:'other'},f.item),f.work.remoteObjectKey(source,f.item));
 assert.notEqual(f.work.remoteObjectKey({...source,container:'other/repo'},f.item),f.work.remoteObjectKey(source,f.item));
});
test('platform confirmation refuses changed result, code, source, policy, auth and unsupported actions',async t=>{
 for(const change of ['result','code','source','policy','auth']) {
  const f=await actionFixture(t),d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'report'}]);
  if(change==='result')f.store.updateRun('finished-run',{result:'replacement'});
  if(change==='close')f.work.close();
  if(change==='code')writeFileSync(join(f.g.project('demo'),'changed'),'changed');
  if(change==='source')f.set([fact('1',2)]);
  if(change==='policy')f.work.pauseSource(source.id,f.work.source(source.id).revision,true);
  if(change==='auth')f.work.authenticationConflict(source.id);
  await assert.rejects(f.work.confirmAction(d.id,d.revision));assert.equal(f.writes(),0);
 }
 const f=await actionFixture(t);for(const kind of ['merge','createPR','approve','commit','transition'])await assert.rejects(f.work.previewAction(f.item.id,'finished-run',[{kind}]));
 await assert.rejects(f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'x'.repeat(6001)}]),/6000/);
 const d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'ok'}]);f.work.cancelAction(d.id,d.revision);await assert.rejects(f.work.confirmAction(d.id,d.revision));
});
test('partial success retains first comment, never executes later actions after unknown, and reconcile cannot infer comment nonexecution',async t=>{
 const f=await actionFixture(t);let calls=[];f.adapter.performAction=async(_s,a)=>{calls.push(a.kind);if(a.kind==='close')throw new Error('timeout');return {remoteId:'saved-comment'};};
 const d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'ok'},{kind:'close'}]);await f.work.confirmAction(d.id,d.revision);
 assert.deepEqual(calls,['comment','close']);assert.deepEqual(d.actionIds.map(id=>f.store.externalAction(id).state),['delivered','unknown']);
 const unknown=f.store.externalAction(d.actionIds[1]);f.adapter.reconcileAction=async()=>({state:'state_satisfied',verified:true});await f.work.reconcileAction(unknown.id,unknown.revision);
 assert.equal(f.store.externalAction(unknown.id).state,'state_satisfied');assert.equal(f.store.externalDraft(d.id).state,'delivered');
 const f2=await actionFixture(t);f2.adapter.performAction=async()=>{throw new Error('timeout');};const c=await f2.work.previewAction(f2.item.id,'finished-run',[{kind:'comment',body:'ok'},{kind:'close'}]);await f2.work.confirmAction(c.id,c.revision);
 const a=f2.store.externalAction(c.actionIds[0]);assert.equal(f2.store.externalAction(c.actionIds[1]).state,'pending');f2.adapter.reconcileAction=async()=>({state:'state_satisfied',verified:true});await f2.work.reconcileAction(a.id,a.revision);assert.equal(f2.store.externalAction(a.id).state,'unknown');
 f2.adapter.reconcileAction=async()=>({state:'unknown'});const current=f2.store.externalAction(a.id);await f2.work.reconcileAction(a.id,current.revision);assert.ok(f2.store.unresolvedExternalAction(a.remoteObjectKey));
});
test('ownFact covers sending before receipt; exact author/object/content required and expiry retains gate',async t=>{
 const f=await actionFixture(t),d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'ok'}]);let observed;
 f.adapter.performAction=async(s,a)=>{observed=a;const comment={id:'not-yet-saved',kind:'comment',actor:s.account,author:s.account,text:a.payload.body,objectId:a.objectId,objectType:a.objectType};assert.equal(f.work.ownFact(s,comment),true);assert.equal(f.work.ownFact(s,{...comment,actor:'forger'}),false);assert.equal(f.work.ownFact(s,{...comment,objectId:'2'}),false);assert.equal(f.work.ownFact(s,{...comment,text:'handwritten'}),false);throw new Error('lost receipt');};
 await f.work.confirmAction(d.id,d.revision);let a=f.store.externalAction(observed.id);f.store.saveExternalAction({...a,expiresAt:0},a.revision);f.work.prune();a=f.store.externalAction(a.id);assert.equal(a.payload,undefined);assert.equal(a.state,'unknown');assert.ok(f.store.unresolvedExternalAction(a.remoteObjectKey));
 const current=f.work.source(source.id);f.work.pauseSource(source.id,current.revision,true);let auth;f.adapter.authenticate=async s=>{auth=s;return {host:s.host,account:s.account};};f.adapter.reconcileAction=async()=>({state:'unknown'});await f.work.reconcileAction(a.id,a.revision);assert.equal(auth.account,source.account);
 f.adapter.authenticate=async()=>({host:source.host,account:'switched'});await assert.rejects(f.work.reconcileAction(a.id,f.store.externalAction(a.id).revision),/原认证/);
});
test('two-process crash after external acceptance retains sending gate across source/account/config and TTL changes',async t=>{
 const f=await actionFixture(t),d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'accepted before crash'}]),dir=join(f.store.dir,'..'),configFile=join(dir,'config-fixture.json'),factFile=join(dir,'fact.json'),remote=join(dir,'remote.txt');
 writeFileSync(configFile,JSON.stringify(f.config));writeFileSync(factFile,JSON.stringify(fact()));
 const child=spawnSync(process.execPath,[fileURLToPath(new URL('./fixtures/action-crash.mjs',import.meta.url)),f.store.dir,configFile,factFile,d.id,remote],{encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);assert.match(readFileSync(remote,'utf8'),/accepted before crash/);
 const action=f.store.externalAction(d.actionIds[0]);assert.equal(action.state,'sending');
 const other=spawnSync(process.execPath,['--input-type=module','-e',`import {Store} from ${JSON.stringify(new URL('../src/store.mjs',import.meta.url).href)};const store=new Store(process.argv[1],JSON.parse(process.argv[2]));if(!store.unresolvedExternalAction(process.argv[3]))process.exit(8);store.close();`,f.store.dir,JSON.stringify({...f.config,sources:[]}),action.remoteObjectKey],{encoding:'utf8',timeout:10000});assert.equal(other.status,0,other.stderr);
 f.store.saveExternalAction({...action,expiresAt:0},action.revision);f.work.prune();f.work.configure([{...source,id:'new-source',account:'other',profile:'other',container:'ORG/REPO'}]);assert.ok(f.store.unresolvedExternalAction(action.remoteObjectKey));
 const current=f.store.externalAction(action.id);assert.throws(()=>f.store.saveExternalAction({...current,id:'another-action',sourceId:'new-source',sourceConfig:{...source,account:'other'},revision:undefined},undefined),/UNIQUE/);
 assert.throws(()=>f.store.saveExternalAction({...current,remoteObjectKey:'different-object'},current.revision),/不可修改|身份不完整/);
});
test('actual P005 Store rejects upgraded schema; failed upgrade and complete backup restore preserve v1 data and fingerprint',async t=>{
 const {gunzipSync}=await import('node:zlib'),{createHash}=await import('node:crypto');const dir=mkdtempSync(join(tmpdir(),'p007-upgrade-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const bytes=gunzipSync(readFileSync(new URL('./fixtures/p005-store.mjs.gz',import.meta.url)));assert.equal(createHash('sha256').update(bytes).digest('hex'),'c256ac055260356680eae5179d055dfaec1ffe3b62d61ed46f2ace35b794de2e');
 const code=bytes.toString().replace(/from '(\.\/[^']+)'/g,(_match,path)=>`from '${new URL(path,new URL('../src/store.mjs',import.meta.url)).href}'`),modulePath=join(dir,'p005-store.mjs');writeFileSync(modulePath,code);
 const {Store:OldStore}=await import(new URL('file://'+modulePath).href),config={projects:{demo:join(dir,'project')},ownerOpenId:'owner'};mkdirSync(config.projects.demo);
 const state=join(dir,'state'),old=new OldStore(state,config);old.bind('owner','thread-old');const scope=old.db.prepare("SELECT value FROM metadata WHERE key='scope'").get().value;old.close();
 const db=join(state,'gateway.sqlite'),backup=join(dir,'backup.sqlite');copyFileSync(db,backup);
 const upgraded=new Store(state,config);assert.equal(upgraded.binding('owner'),'thread-old');assert.equal(upgraded.db.prepare("SELECT value FROM metadata WHERE key='workitem_schema'").get().value,'4');upgraded.close();assert.throws(()=>new OldStore(state,config),/不支持的工作项状态版本/);
 copyFileSync(backup,db);const restored=new OldStore(state,config);assert.equal(restored.binding('owner'),'thread-old');assert.equal(restored.db.prepare("SELECT value FROM metadata WHERE key='scope'").get().value,scope);
 restored.db.exec("CREATE TRIGGER injected_upgrade BEFORE INSERT ON metadata WHEN NEW.key='workitem_schema' AND NEW.value='4' BEGIN SELECT RAISE(ABORT,'injected v4 migration'); END;");restored.close();
 const before=createHash('sha256').update(readFileSync(db)).digest('hex');assert.throws(()=>new Store(state,config),/injected v4 migration/);assert.equal(createHash('sha256').update(readFileSync(db)).digest('hex'),before);
 const intact=new OldStore(state,config);assert.equal(intact.binding('owner'),'thread-old');assert.equal(intact.db.prepare("SELECT value FROM metadata WHERE key='scope'").get().value,scope);assert.equal(intact.db.prepare("SELECT name FROM sqlite_master WHERE name='external_actions'").get(),undefined);intact.close();
});
test('action Store rejects null, empty, noncanonical identity and invalid state rather than bypassing unique gate',async t=>{
 const f=await actionFixture(t),d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'ok'}]),a=f.store.externalAction(d.actionIds[0]);
 for(const remoteObjectKey of [undefined,'null','[]','["github","","org/repo","issue","1"]','["github","HOST","Org/Repo","issue","1"]'])assert.throws(()=>f.store.saveExternalAction({...a,id:'invalid-'+String(remoteObjectKey),remoteObjectKey}));
 assert.throws(()=>f.store.saveExternalAction({...a,id:'bad-state',state:'whatever'}));
 assert.notEqual(f.work.remoteObjectKey({...source,provider:'meegle',container:'ProjectA'},f.item),f.work.remoteObjectKey({...source,provider:'meegle',container:'projecta'},f.item));
});
test('unreliable or expired actual input/code evidence is rejected instead of snapshotting an old report at preview',async t=>{
 for(const patch of [{snapshotId:undefined},{evidenceIncomplete:true},{evidenceExpired:true}]){const f=await actionFixture(t);f.store.updateRun('finished-run',patch);await assert.rejects(f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'report'}]));assert.equal(f.writes(),0);}
 const f=await actionFixture(t);f.work.updateAttempt(f.attempt.id,{inputEvidence:{contextDigest:'wrong'}});await assert.rejects(f.work.previewAction(f.item.id,'finished-run',[{kind:'close'}]),/输入证据/);
});
test('post-send receipt persistence failure is unknown; observed author conflict freezes and invalidates auth generation',async t=>{
 const f=await actionFixture(t),d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'ok'}]),save=f.store.saveExternalAction.bind(f.store);let rejected=false;
 f.store.saveExternalAction=(row,revision)=>{if(row.remoteId&&!rejected){rejected=true;throw new Error('disk write failed after send');}return save(row,revision);};await f.work.confirmAction(d.id,d.revision);assert.equal(f.writes(),1);assert.equal(f.store.externalAction(d.actionIds[0]).state,'unknown');assert.ok(f.store.unresolvedExternalAction(d.remoteObjectKey));
 const f2=await actionFixture(t),d2=await f2.work.previewAction(f2.item.id,'finished-run',[{kind:'comment',body:'ok'}]);f2.adapter.reconcileAction=async(_s,a)=>({state:'delivered',remoteId:a.remoteId,author:'wrong-account',payloadHash:a.payloadHash,verified:true});await f2.work.confirmAction(d2.id,d2.revision);assert.equal(f2.store.externalAction(d2.actionIds[0]).state,'unknown');assert.equal(f2.work.source(source.id).authGeneration,2);
});

test('real result tolerates same-business proof refresh during and after run while drafts bind current proof',async t=>{
 const A='a'.repeat(40),B='b'.repeat(40),C='c'.repeat(40),proofFact=(proof=1,body=1,head=B)=>({id:'1',type:'pr',version:proof,state:'open',title:'Fix',body:'body '+body,evidence:{complete:true,baseSha:A,headSha:head,mergeBaseSha:C,headProof:{actor:'untrusted-'+proof,activityId:'activity-'+proof}},facts:[{id:'body',kind:'body',actor:'trusted',version:body,businessKey:'body '+body,text:'body '+body},{id:'head',kind:'head',actor:'untrusted-'+proof,version:proof,businessKey:head,text:'proof '+proof}]});
 const f=fixture(t,{mode:'inspect',types:['pr']}),n=native(f),item=await discover(f,[proofFact()]),attempt=f.work.attempt(item.activeAttemptId),frozen=structuredClone(attempt.inputEvidence);
 f.adapter.availableActions=async()=>['comment','close'];f.adapter.performAction=async()=>{throw new Error('must remain preview only');};f.adapter.reconcileAction=async()=>({state:'unknown'});
 f.set([proofFact(2)]);await f.work.scan(source.id);assert.equal(f.work.item(item.id).latestRevisionId,attempt.sourceRevision);assert.deepEqual(f.work.attempt(attempt.id).inputEvidence,frozen);
 await f.work.handleEvent(n.agent,{type:'message',sessionId:attempt.sessionId,runId:attempt.turnId,text:'Original actual code review'});await f.work.handleEvent(n.agent,{type:'completed',sessionId:attempt.sessionId,runId:attempt.turnId,status:'completed'});
 assert.equal(f.store.runRecord(attempt.runId).evidenceIncomplete,undefined);assert.ok(f.store.runRecord(attempt.runId).snapshotId);
 const first=await f.work.previewAction(item.id,attempt.runId,[{kind:'comment',body:'review'}]);
 f.set([proofFact(3)]);await f.work.scan(source.id);await assert.rejects(f.work.confirmAction(first.id,first.revision));
 const second=await f.work.previewAction(item.id,attempt.runId,[{kind:'comment',body:'new preview actual old result'}]);assert.notEqual(second.id,first.id);assert.deepEqual(f.work.attempt(attempt.id).inputEvidence,frozen);assert.equal(n.calls(),1);
 f.set([proofFact(4,2)]);await f.work.scan(source.id);await assert.rejects(f.work.previewAction(item.id,attempt.runId,[{kind:'comment',body:'old report must not authorize changed body'}]));
 f.set([proofFact(5,1,C)]);await f.work.scan(source.id);await assert.rejects(f.work.previewAction(item.id,attempt.runId,[{kind:'comment',body:'old report must not authorize changed head'}]));
});
test('trusted provider preflight failures are failed before writer while arbitrary submitted false stays unknown',async t=>{
 const {GitHubSource}=await import('../src/sources/github.mjs');
 for(const failure of ['state','identity','scope','read']) {
  const f=await actionFixture(t),d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'ok'}]);let writes=0;
  const provider=new GitHubSource({cli:async()=>{throw new Error('not used');}});provider.authenticate=async s=>failure==='identity'?{host:s.host,account:'wrong'}:{host:s.host,account:s.account};provider.detail=async()=>{if(failure==='read')throw Object.assign(new Error('read CLI failed'),{code:'exit'});return {id:failure==='scope'?'wrong':undefined,state:failure==='state'?'CLOSED':'OPEN'};};provider.api=async()=>{writes++;throw new Error('writer invoked');};
  f.adapter.performAction=(s,a)=>provider.performAction(s,a);await f.work.confirmAction(d.id,d.revision);
  const a=f.store.externalAction(d.actionIds[0]);assert.equal(writes,0);assert.equal(a.state,'failed');assert.ok(a.nonExecutionProof);assert.equal(f.store.unresolvedExternalAction(d.remoteObjectKey),undefined);
 }
 const f=await actionFixture(t),d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'ok'}]);f.adapter.performAction=async()=>{throw Object.assign(new Error('opaque server response'),{submitted:false,nonExecutionProof:'provider_preflight_before_writer'});};await f.work.confirmAction(d.id,d.revision);assert.equal(f.store.externalAction(d.actionIds[0]).state,'unknown');
});
test('startup recovery converts interrupted platform sending to unknown without retrying or dropping gate',async t=>{
 const f=await actionFixture(t),d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'ok'}]),a=f.store.externalAction(d.actionIds[0]);f.store.saveExternalDraft({...d,state:'sending'},d.revision);f.store.saveExternalAction({...a,state:'sending'},a.revision);
 f.work.recover();assert.equal(f.store.externalAction(a.id).state,'unknown');assert.equal(f.store.externalDraft(d.id).state,'unknown');assert.ok(f.store.unresolvedExternalAction(d.remoteObjectKey));assert.equal(f.writes(),0);
});
test('provider ordering hints need not equal the immutable submitted context digest for an unchanged business result',async t=>{
 const f=fixture(t),n=native(f),read=f.adapter.read;let hint=20;f.adapter.read=async(...args)=>({...await read(...args),version:++hint});
 const item=await discover(f,[keyedFact()]),a=f.work.attempt(item.activeAttemptId),input=structuredClone(a.inputEvidence);assert.equal(n.calls(),1);
 await f.work.handleEvent(n.agent,{type:'message',sessionId:a.sessionId,runId:a.turnId,text:'Actual unchanged business result'});await f.work.handleEvent(n.agent,{type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'completed'});
 f.adapter.availableActions=async()=>['comment'];f.adapter.performAction=async()=>{};f.adapter.reconcileAction=async()=>({state:'unknown'});
 const draft=await f.work.previewAction(item.id,a.runId,[{kind:'comment',body:'unchanged business'}]);assert.equal(draft.resultRunId,a.runId);assert.deepEqual(f.work.attempt(a.id).inputEvidence,input);
});
test('final provider writer guard rejects local pause policy ABA and code change during its last detail await',async t=>{
 const {GitHubSource}=await import('../src/sources/github.mjs');
 for(const change of ['pause','aba','code','result','proof','auth','close']) {
  const f=await actionFixture(t);let reached,release,writes=0;const atDetail=new Promise(r=>reached=r),blocked=new Promise(r=>release=r),provider=new GitHubSource({cli:async()=>{throw new Error('unused');}}),expected={id:'I_1',state:'OPEN',updatedAt:'version1',body:'original body'};
  f.adapter.availableActions=async()=>[{kind:'comment',remoteNodeId:expected.id,expectedRemoteState:'open',remoteVersion:expected.updatedAt,detailDigest:provider.detailEvidence(expected).digest}];
  const d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'approved'}]);
  provider.authenticate=async s=>({host:s.host,account:s.account});provider.detail=async()=>{reached();await blocked;return expected;};provider.api=async()=>{writes++;throw new Error('writer began');};
  f.adapter.performAction=(...args)=>provider.performAction(...args);const sending=f.work.confirmAction(d.id,d.revision);await atDetail;
  if(change==='pause'||change==='aba'){f.work.pauseSource(source.id,f.work.source(source.id).revision,true);if(change==='aba')f.work.pauseSource(source.id,f.work.source(source.id).revision,false);}
  if(change==='close')f.work.close();
  if(change==='code')writeFileSync(join(f.g.project('demo'),'changed'),'changed');if(change==='result')f.store.updateRun('finished-run',{result:'replacement'});if(change==='proof')f.work.ingest(f.work.source(source.id),{...fact(),context:{proof:'new'}});if(change==='auth')f.work.authenticationConflict(source.id);
  release();await sending;assert.equal(writes,0);assert.equal(f.store.externalAction(d.actionIds[0]).state,'failed');assert.equal(f.store.unresolvedExternalAction(d.remoteObjectKey),undefined);
 }
});
test('read-only reconcile cannot release a known local in-flight writer even if target is already satisfied',async t=>{
 const f=await actionFixture(t),d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'close'}]);let reached,release;const started=new Promise(r=>reached=r),blocked=new Promise(r=>release=r);f.adapter.performAction=async()=>{reached();await blocked;throw new Error('late writer outcome unknown');};f.adapter.reconcileAction=async()=>({state:'state_satisfied',verified:true});const sending=f.work.confirmAction(d.id,d.revision);await started;const action=f.store.externalAction(d.actionIds[0]);
 try {await f.work.reconcileAction(action.id,action.revision);}catch{}assert.ok(f.store.unresolvedExternalAction(d.remoteObjectKey));const next=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'must remain blocked'}]);await assert.rejects(f.work.confirmAction(next.id,next.revision));
 release();await sending;const unknown=f.store.externalAction(action.id);assert.equal(unknown.state,'unknown');await f.work.reconcileAction(unknown.id,unknown.revision);assert.equal(f.store.externalAction(action.id).state,'state_satisfied');
});

test('close discards late scan without checkpoint or dispatch and holds admitted facts',async t=>{
 const f=fixture(t);let finish,started;const ready=new Promise(r=>started=r);let closes=0;
 f.adapter.close=()=>{closes++;};f.adapter.scan=()=>{started();return new Promise(r=>finish=r);};
 const pending=f.work.tick();await ready;f.work.close();finish({complete:true,items:[fact()],checkpoint:'late'});await pending;
 assert.equal(closes,1);assert.equal(f.calls(),0);assert.equal(f.store.workItemRecords().length,0);assert.equal(f.work.source(source.id).checkpoint,undefined);
 f.work.close();assert.equal(closes,1);
});
test('close during authentication never begins scan',async t=>{
 const f=fixture(t);let finish;f.adapter.authenticate=()=>new Promise(r=>finish=r);let scans=0;f.adapter.scan=async()=>{scans++;return {complete:true,items:[]};};
 const pending=f.work.scan(source.id);f.work.close();finish({host:source.host,account:source.account});await pending;assert.equal(scans,0);
});
test('closed dispatch never observes projects or consumes admitted unsent revisions',async t=>{
 const f=fixture(t);native(f);f.set([fact()]);await f.work.scan(source.id);const item=f.store.workItemRecords()[0];let observations=0;f.g.collaborations.observeProject=async()=>{observations++;};
 f.work.close();await f.work.dispatch(item.id);assert.equal(observations,0);assert.equal(f.store.workAttempts().length,0);assert.equal(f.work.item(item.id).state,'awaiting_resume');assert.equal(f.work.item(item.id).processedRevisionId,undefined);
});

test('close during dispatch project wait leaves admitted revision awaiting resume without an attempt',async t=>{
 const f=fixture(t);native(f);f.set([fact()]);await f.work.scan(source.id);const item=f.store.workItemRecords()[0];let release,reached;const ready=new Promise(r=>reached=r);f.g.collaborations.observeProject=()=>{reached();return new Promise(r=>release=r);};
 const pending=f.work.dispatch(item.id);await ready;f.work.close();release();await pending;assert.equal(f.store.workAttempts().length,0);assert.equal(f.work.item(item.id).state,'awaiting_resume');assert.equal(f.work.item(item.id).processedRevisionId,undefined);
});
test('service stop cancels an entered CLI writer as unknown and retains object gate',async t=>{
 const {GitHubSource}=await import('../src/sources/github.mjs');
 const f=await actionFixture(t,{cliPath:process.execPath}),dir=join(f.store.dir,'writer'),readyPath=join(dir,'ready');
 mkdirSync(dir);
 const script='require("node:fs").mkdirSync(process.argv[1]); setInterval(() => {}, 1000);';
 let writing;
 const provider=new GitHubSource({env:{},cli(path,args,options){
  writing=sourceCli(path,['-e',script,'--',readyPath,...args],options);
  return writing;
 }});
 const expected={id:'I_1',state:'OPEN',updatedAt:'version1',body:'body'};
 f.adapter.availableActions=async()=>[{kind:'comment',remoteNodeId:expected.id,expectedRemoteState:'open',remoteVersion:expected.updatedAt,detailDigest:provider.detailEvidence(expected).digest}];
 const d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'approved'}]);provider.authenticate=async s=>({host:s.host,account:s.account});provider.detail=async()=>expected;
 f.adapter.performAction=(...args)=>provider.performAction(...args);
 f.adapter.close=()=>provider.close();

 const {promise:ready,resolve:markReady,reject:failReady}=Promise.withResolvers();
 const watcher=watch(dir,()=>{if(existsSync(readyPath))markReady();});
 watcher.once('error',failReady);
 const pending=f.work.confirmAction(d.id,d.revision);
 try {
  await Promise.race([ready,pending.then(()=>assert.fail('CLI writer finished before signalling readiness'))]);
  f.g.stopped=true;
  f.runs.close();
  f.work.close();
  await assert.rejects(writing,{code:'cancelled'});
  await pending;
 } finally {
  watcher.close();
  provider.close();
  await pending.catch(()=>{});
 }
 const action=f.store.externalAction(d.actionIds[0]);assert.equal(action.state,'unknown');assert.ok(f.store.unresolvedExternalAction(action.remoteObjectKey));assert.equal(f.store.externalDraft(d.id).state,'unknown');
});

test('close and restart hold a newly admitted revision even when its previous attempt already ended',async t=>{
 for(const operation of ['close','recover']) {
 const f=fixture(t),n=native(f),item=await discover(f),a=f.work.attempt(item.activeAttemptId);
 await f.work.handleEvent(n.agent,{type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'completed'});
 f.set([fact('1',2)]);await f.work.scan(source.id);assert.notEqual(f.work.item(item.id).latestRevisionId,f.work.item(item.id).processedRevisionId);
 f.work[operation]();assert.equal(f.work.item(item.id).state,'awaiting_resume');assert.equal(f.store.workAttempts().length,1);
 }
});

test('owner resumes a new revision after normal close and reopen without rewriting completed history',async t=>{
 const f=fixture(t),n=native(f),first=await discover(f),a=f.work.attempt(first.activeAttemptId);
 await f.work.handleEvent(n.agent,{type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'completed'});await f.work.idle();
 const history=structuredClone(f.work.attempt(a.id)),oldRun=structuredClone(f.store.runRecord(a.runId));
 f.set([fact('1',2)]);await f.work.scan(source.id);const pending=f.work.item(first.id);assert.notEqual(pending.latestRevisionId,history.sourceRevision);
 f.g.stopped=true;f.runs.close();f.work.close();await f.work.idle();f.store.close();f.store.close=()=>{};
 const store=new Store(f.store.dir,f.config),runs=new Runs({store,config:f.config,messenger:f.g.messenger,log(){}}),g={...f.g,store,runs,stopped:false};
 const work=new WorkItems({gateway:g,providers:{github:f.adapter}});g.workitems=work;g.submitTurn=async(id,operation,_publication,run)=>operation(turnId=>store.atomic(()=>{runs.accepted(run.id,id,turnId);work.accepted(run,id,turnId);}));
 t.after(()=>{work.close();store.close();});runs.recover();work.recover();
 const held=work.item(first.id);assert.equal(held.state,'awaiting_resume');await work.scan(source.id);await work.dispatch(first.id);await work.idle();assert.equal(n.calls(),1);assert.equal(store.workAttempts().length,1);
 await assert.rejects(work.resume(first.id,pending.revision),/状态已变化/);
 const current=work.item(first.id);await work.resume(first.id,current.revision);await work.idle();assert.equal(n.calls(),2);assert.equal(store.workAttempts().length,2);
 const resumed=work.attempt(work.item(first.id).activeAttemptId);assert.notEqual(resumed.id,a.id);assert.equal(resumed.sourceRevision,pending.latestRevisionId);assert.deepEqual(work.attempt(a.id),history);assert.deepEqual(store.runRecord(a.runId),oldRun);
 await assert.rejects(work.resume(first.id,current.revision),/状态已变化/);await work.dispatch(first.id);await work.idle();assert.equal(n.calls(),2);assert.equal(store.workAttempts().length,2);
});

test('Meegle opaque current observations preserve real A B A occurrences across the adapter and WorkItems',async t=>{
 const f=fixture(t,{provider:'meegle',host:'project.feishu.cn',container:'space',types:['custom'],filters:{states:['active']}});const epoch=Date.parse('2026-01-01T00:00:00Z');let title='A',time=epoch+352,initial=true;const operations=[{op_record_module:'work_item_mod',operation_type:'create',operator_type:'user',operator:'trusted',operation_time:time,project_key:'space',work_item_id:'1',work_item_type_key:'custom',record_contents:[{object:{object_type:'work_item',object_value:'1'},new:[],old:[]}]}];
 f.work.providers.meegle=new MeegleSource({cli:async(_path,args)=>{const key=args.slice(2,4).join(' ');const idx=args.indexOf('--params'),p=idx<0?{}:JSON.parse(args[idx+1]);
  if(key==='auth status')return JSON.stringify({authenticated:true,host:'project.feishu.cn'});
  if(key==='user me')return JSON.stringify({user_key:'actor'});
  if(key==='workitem meta-types')return JSON.stringify({list:[{type_key:'custom'}]});
  if(key==='workitem meta-fields')return JSON.stringify({list:[{field_key:'description',field_type:'multi-text'},{field_key:'name',field_type:'_name'},{field_key:'work_item_status',field_type:'_work_item_status',option:[{option_id:'active'}]}],pagination:{page_num:1,total:3,has_more:false}});
  if(key==='workitem query')return JSON.stringify({data:{'1':[{moql_field_list:[{key:'work_item_id',value_type:'long_value',value:{long_value:1}}]}]},list:[{count:1,group_infos:[{group_id:'1'}]}],session_id:'session'});
  if(key==='workitem get')return JSON.stringify({work_item_attribute:{owned_project:{key:'space'},work_item_type:{key:'custom'},work_item_id:'1',work_item_mod:'状态流',work_item_name:title,work_item_status:{key:'active'},create_by:{key:'trusted'},create_time:'2026-01-01T00:00:00Z'},work_item_fields:[]});
  if(key==='workitem list-op-records'){if(!initial&&operations.at(-1).operation_time!==time)operations.push({op_record_module:'field_mod',operation_type:'modify',operator_type:'user',operator:'trusted',operation_time:time,project_key:'space',work_item_id:'1',work_item_type_key:'custom',record_contents:[{object:{object_type:'field',object_value:'name'},object_property:null,new:[title],old:['previous']}]});return JSON.stringify({op_records:operations,has_more:false});}
  throw new Error('unexpected '+key);
 }});
 await f.work.scan(source.id);const first=f.store.workItemRecords()[0].latestRevisionId;assert.equal(f.store.workRevisions()[0].eligible,true);initial=false;
 title='B';time=epoch+2000;await f.work.scan(source.id);const second=f.store.workItemRecords()[0].latestRevisionId;
 title='A';time=epoch+3000;await f.work.scan(source.id);assert.equal(f.store.workRevisions().length,3);const latest=f.store.workRevisions().at(-1);assert.equal(latest.occurrence,1);assert.equal(latest.eligible,true);assert.notEqual(latest.id,first);assert.notEqual(latest.id,second);
 await f.work.scan(source.id);assert.equal(f.store.workRevisions().length,3);
 const binding=f.work.source(source.id),observation=await f.work.providers.meegle.read(binding.config,'1','custom');title='B';time=epoch+4000;await f.work.scan(source.id);
 f.work.ingest(binding,observation,false,latest.id);assert.equal(f.store.workRevisions().length,4);assert.equal(f.store.workRevisions().at(-1).fact.title,'B');
 const provider=f.work.providers.meegle,originalScan=provider.scan.bind(provider);let ready,release;const observedReady=new Promise(r=>ready=r),blocked=new Promise(r=>release=r);provider.scan=async s=>{const result=await originalScan(s);ready();await blocked;return result;};
 title='A';time=epoch+5000;const pending=f.work.scan(source.id);await observedReady;const expected=f.store.workItemRecords()[0].latestRevisionId;title='C';time=epoch+6000;const current=await provider.read(binding.config,'1','custom');f.work.ingest(binding,current,false,expected);release();await pending;assert.equal(f.store.workRevisions().length,5);assert.equal(f.store.workRevisions().at(-1).fact.title,'C');
});

test('specific state option is selected by optionId, unavailable and ambiguous choices cannot be previewed',async t=>{
 const f=await actionFixture(t),options=[{kind:'state-transition',optionId:'state:first',stateKey:'one',available:true},{kind:'state-transition',optionId:'state:second',stateKey:'two',available:true},{kind:'state-transition',optionId:'state:missing',stateKey:'three',available:false,missingRequired:[{key:'resolution'}]}];f.adapter.availableActions=async()=>options;
 const d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'state-transition',optionId:'state:second'}]);assert.equal(f.store.externalAction(d.actionIds[0]).providerData.stateKey,'two');assert.equal(f.writes(),0);
 await assert.rejects(f.work.previewAction(f.item.id,'finished-run',[{kind:'state-transition'}]));await assert.rejects(f.work.previewAction(f.item.id,'finished-run',[{kind:'state-transition',optionId:'state:missing'}]));
 options.push({...options[1]});await assert.rejects(f.work.previewAction(f.item.id,'finished-run',[{kind:'state-transition',optionId:'state:second'}]));
});
test('settled state writer accepts only exact verified goal satisfaction and never comment goal satisfaction',async t=>{
 for(const wrong of [false,true]){const f=await actionFixture(t);f.adapter.availableActions=async()=>[{kind:'state-transition',optionId:'state:two',stateKey:'two',available:true}];f.adapter.reconcileAction=async()=>({state:'state_satisfied',verified:true,goal:{kind:'state-transition',stateKey:wrong?'other':'two'}});
 const d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'state-transition',optionId:'state:two'}]);await f.work.confirmAction(d.id,d.revision);assert.equal(f.store.externalAction(d.actionIds[0]).state,wrong?'unknown':'state_satisfied');assert.equal(f.writes(),1);await assert.rejects(f.work.confirmAction(d.id,d.revision));assert.equal(f.writes(),1);}
});
test('changed exact state option invalidates confirmation rather than selecting another same-kind option',async t=>{
 const f=await actionFixture(t);let options=[{kind:'state-transition',optionId:'state:two',stateKey:'two',available:true}];f.adapter.availableActions=async()=>options;
 const d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'state-transition',optionId:'state:two'}]);options=[{kind:'state-transition',optionId:'state:one',stateKey:'one',available:true}];await assert.rejects(f.work.confirmAction(d.id,d.revision));assert.equal(f.writes(),0);
});

test('Meegle unknown comments without receipt IDs reconcile only exact action correlation, never a bare success',async t=>{
 const f=await actionFixture(t,{provider:'meegle',host:'project.feishu.cn',container:'space'});f.work.providers.meegle=f.adapter;f.adapter.authenticate=async()=>({host:'project.feishu.cn',account:source.account});f.adapter.performAction=async()=>{throw new Error('receipt lost');};
 const d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'exact report'}]),actionId=d.actionIds[0];assert.match(f.store.externalAction(actionId).payload.body,/\[god-action:/);assert.doesNotMatch(f.store.externalAction(actionId).payload.body,/<!--/);
 await f.work.confirmAction(d.id,d.revision);let a=f.store.externalAction(actionId);assert.equal(a.state,'unknown');
 f.adapter.reconcileAction=async()=>({state:'delivered',verified:true,remoteId:'1234567890123456789',author:source.account,payloadHash:a.payloadHash});await f.work.reconcileAction(a.id,a.revision);a=f.store.externalAction(a.id);assert.equal(a.state,'unknown');
 f.adapter.reconcileAction=async()=>({state:'delivered',verified:true,remoteId:'1234567890123456789',author:source.account,payloadHash:a.payloadHash,correlatedActionId:a.id});await f.work.reconcileAction(a.id,a.revision);a=f.store.externalAction(a.id);assert.equal(a.state,'delivered');assert.equal(a.remoteId,'1234567890123456789');
});

async function meegleCompleted(t,{lostCommentReply=false,stateFailure=false}={}) {
 const f=fixture(t,{provider:'meegle',host:'project.feishu.cn',container:'space',types:['custom'],filters:{states:['active']}}),comments=[];let state='active',commentWrites=0,stateWrites=0,failState=stateFailure;
 const provider=new MeegleSource({cli:async(_path,args)=>{
  const key=args.slice(2,4).join(' '),i=args.indexOf('--params'),p=i<0?{}:JSON.parse(args[i+1]);let r;
  if(key==='auth status')r={authenticated:true,host:'project.feishu.cn'};
  else if(key==='user me')r={user_key:'actor'};
  else if(key==='workitem meta-types')r={list:[{type_key:'custom'}]};
  else if(key==='workitem meta-fields')r={list:[{field_key:'description',field_type:'multi-text'},{field_key:'name',field_type:'_name'},{field_key:'work_item_status',field_type:'_work_item_status',option:[{option_id:'active'},{option_id:'done'}]}],pagination:{page_num:1,total:3,has_more:false}};
  else if(key==='workitem get')r={work_item_attribute:{owned_project:{key:'space'},work_item_type:{key:'custom'},work_item_id:'1',work_item_mod:'状态流',work_item_name:'Actual synthetic title',work_item_status:{key:state}},work_item_fields:[{key:'description',value:'Actual synthetic body'}]};
  else if(key==='workitem list-op-records')r={op_records:[{op_record_module:'field_mod',operation_type:'modify',operator_type:'user',operator:'trusted',operation_time:100,project_key:'space',work_item_id:'1',work_item_type_key:'custom',record_contents:[{object:{object_type:'field',object_value:'description'},object_property:null,new:['Actual synthetic body'],old:[]}]}],has_more:false};
  else if(key==='workflow list-state-transitions')r={state_key:state,transition:[{id:901,state_key:'done',state_name:'Completed'}]};
  else if(key==='workflow list-state-required')r={form_items:[]};
  else if(key==='comment add'){commentWrites++;comments.push({comment_id:String(8000000000000000100n+BigInt(commentWrites)),content:p.content+'\n',creator:'actor',created_at:'2026-01-01 00:00:00',file_url:''});if(lostCommentReply)throw Object.assign(new Error('lost reply'),{code:'timeout'});r={action:'create',success:true};}
  else if(key==='comment list')r={comments,pagination:{page_num:1,page_size:20,total:comments.length,total_pages:Math.ceil(comments.length/20)}};
  else if(key==='workflow transition-state'){stateWrites++;if(failState)throw Object.assign(new Error('transport lost'),{code:'timeout'});state='done';r={};}
  else throw new Error('unexpected '+key);return JSON.stringify(r);
 }});f.work.providers.meegle=provider;
 const binding=f.work.source(source.id),fact=await provider.read(binding.config,'1','custom'),item=f.work.ingest(binding,fact),revision=f.store.workRevisions(item.id)[0],snapshot=(await import('../src/workspace.mjs')).workspaceSnapshot(f.g.project('demo'));
 const hash=(await import('node:crypto')).createHash('sha256').update(JSON.stringify(fact,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v)).digest('hex');
 f.store.saveWorkAttempt({id:'finished-attempt',itemId:item.id,sourceId:source.id,sourceRevision:revision.id,bindingRevision:1,policyRevision:1,authGeneration:1,mode:'write',active:false,state:'completed',runId:'finished-run',inputEvidence:{sourceRevision:revision.id,businessDigest:revision.businessDigest,contextDigest:hash}});
 f.store.createRun({id:'finished-run',project:'demo',source:'workitem',workItemId:item.id,attemptId:'finished-attempt',state:'completed',executionEnded:true,result:'Verified synthetic report',snapshotId:snapshot.id});
 return {...f,item,provider,comments,counts:()=>({commentWrites,stateWrites}),satisfyState:()=>{state='done';},allowState:()=>{failState=false;}};
}
test('actual Meegle adapter and WorkItems deliver comment once then record exact state satisfaction',async t=>{
 const f=await meegleCompleted(t),d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'Complete report'},{kind:'state-transition',optionId:'state:901'}]);assert.deepEqual(f.counts(),{commentWrites:0,stateWrites:0});
 await f.work.confirmAction(d.id,d.revision);assert.equal(f.store.externalDraft(d.id).state,'delivered');assert.deepEqual(d.actionIds.map(id=>f.store.externalAction(id).state),['delivered','state_satisfied']);assert.deepEqual(f.counts(),{commentWrites:1,stateWrites:1});assert.match(f.comments[0].content,/\[god-action:/);await assert.rejects(f.work.confirmAction(d.id,d.revision));assert.equal(f.counts().commentWrites,1);
});
test('Meegle lost comment receipt blocks later actions and new drafts until exact readback resolves original ID',async t=>{
 const f=await meegleCompleted(t,{lostCommentReply:true}),d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'Complete report'},{kind:'state-transition',optionId:'state:901'}]);
 await f.work.confirmAction(d.id,d.revision);assert.deepEqual(f.counts(),{commentWrites:1,stateWrites:0});let a=f.store.externalAction(d.actionIds[0]);assert.equal(a.state,'unknown');assert.equal(a.remoteId,undefined);
 const next=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'another report'}]);await assert.rejects(f.work.confirmAction(next.id,next.revision));assert.equal(f.counts().commentWrites,1);
 await f.work.reconcileAction(a.id,a.revision);a=f.store.externalAction(a.id);assert.equal(a.state,'delivered');assert.equal(a.remoteId,'8000000000000000101');assert.equal(f.store.externalAction(d.actionIds[1]).state,'pending');assert.deepEqual(f.counts(),{commentWrites:1,stateWrites:0});
});
test('Meegle partial success preserves delivered comment while unknown transition is satisfied without a resend',async t=>{
 const f=await meegleCompleted(t,{stateFailure:true}),d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'Complete report'},{kind:'state-transition',optionId:'state:901'}]);
 await f.work.confirmAction(d.id,d.revision);assert.deepEqual(d.actionIds.map(id=>f.store.externalAction(id).state),['delivered','unknown']);assert.deepEqual(f.counts(),{commentWrites:1,stateWrites:1});
 f.satisfyState();const a=f.store.externalAction(d.actionIds[1]);await f.work.reconcileAction(a.id,a.revision);assert.equal(f.store.externalAction(a.id).state,'state_satisfied');assert.equal(f.store.externalDraft(d.id).state,'delivered');assert.deepEqual(f.counts(),{commentWrites:1,stateWrites:1});
});

test('Meegle original unknown comment remains verifiable after payload TTL and source account replacement',async t=>{
 const f=await meegleCompleted(t,{lostCommentReply:true}),d=await f.work.previewAction(f.item.id,'finished-run',[{kind:'comment',body:'Exact expiring report'}]);await f.work.confirmAction(d.id,d.revision);
 let a=f.store.externalAction(d.actionIds[0]);a=f.store.saveExternalAction({...a,expiresAt:0},a.revision);f.work.prune();a=f.store.externalAction(a.id);assert.equal(a.payload,undefined);assert.equal(a.state,'unknown');
 f.work.configure([{...f.work.source(source.id).config,account:'replacement-account'}]);const currentGeneration=f.work.source(source.id).authGeneration;
 await f.work.reconcileAction(a.id,a.revision);a=f.store.externalAction(a.id);assert.equal(a.state,'delivered');assert.equal(a.sourceConfig.account,'actor');assert.equal(f.work.source(source.id).config.account,'replacement-account');assert.equal(f.work.source(source.id).authGeneration,currentGeneration);assert.equal(f.counts().commentWrites,1);
});

test('workflow claim prevents native WorkItems dispatch and automatic attempt prevents explicit claim', async t => {
 const {WorkflowStore}=await import('../packages/god-workflow/store.mjs');
 const f=fixture(t),n=native(f),wb=new WorkflowStore(f.store);
 f.set([fact()]);await f.work.scan(source.id);const item=f.store.workItemRecords()[0],key=f.work.remoteObjectKey(source,item);
 wb.save('delivery',{id:'delivery',sourceKey:key,active:true});wb.ownership.claim(key,'workflow','delivery');
 await f.work.dispatch(item.id);await f.work.idle();assert.equal(n.calls(),0);assert.equal(f.store.workAttempts().length,0);
 wb.update('delivery','delivery',0,{active:false});await f.work.dispatch(item.id);await f.work.idle();assert.equal(n.calls(),1);
 assert.throws(()=>wb.ownership.claim(key,'workflow','another'),/已有执行/);
});
