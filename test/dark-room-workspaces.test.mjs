import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync, statSync, mkdirSync, symlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { writeFixture } from './fixtures/dark-room-write.mjs';
import { workspaceSnapshot, workspaceChanges } from '../src/workspace.mjs';
import { grantRoomWorkspace, roomWorkspacePath, workbenchCwdAllowed } from '../packages/god-core/workspaces.mjs';

test('only explicit approved design starts isolated write tasks; same backend independent members run concurrently',async t=>{
 const f=await writeFixture(t);let coord=f.active()[0];assert.equal(coord.mode,'inspect');
 await f.finish(coord,f.plan([f.writeTask(),f.writeTask('write-two',{memberId:'developer-two'})]));
 const writes=f.active().filter(a=>a.mode==='write');assert.equal(writes.length,2);assert.ok(writes.every(a=>a.turnId));assert.equal(writes[0].backend,writes[1].backend);assert.notEqual(writes[0].cwd,writes[1].cwd);
 for(const a of writes){assert.equal(readFileSync(join(a.cwd,'main.txt'),'utf8'),'baseline\n');assert.ok(workbenchCwdAllowed(f.config,a.cwd));assert.equal(workbenchCwdAllowed(f.config,dirname(a.cwd)),false);assert.throws(()=>grantRoomWorkspace(f.config,f.id,a.memberId,0,dirname(a.cwd)));}
 assert.equal(f.git(['status','--porcelain']),'');assert.equal(f.git(['log','--format=%s']),'fixture');
});

test('design decision rejects implicit approval and autoRelease before workspace or native writes',async t=>{
 const f=await writeFixture(t,{approve:false}),calls=f.calls.length;
 for(const extra of [{},{approveImplementation:true,autoRelease:{enabled:true}}])await assert.rejects(f.w.decide(f.id,{requestKey:'invalid-decision-'+calls,expectedRevision:f.row().revision,note:'continue',...extra}));
 assert.equal(f.calls.length,calls);assert.equal(f.row().workspaces.length,0);assert.equal(f.row().stage,'design');
});

test('raw snapshots and candidate integration preserve BOM CRLF empty file and executable mode',async t=>{
 const f=await writeFixture(t),coord=f.active()[0];await f.finish(coord,f.plan([f.writeTask()]));const a=f.active().find(a=>a.mode==='write');
 const bytes=Buffer.from('\ufeffline\r\n');writeFileSync(join(a.cwd,'main.txt'),bytes);chmodSync(join(a.cwd,'main.txt'),0o755);writeFileSync(join(a.cwd,'empty.txt'),'');
 const raw=workspaceSnapshot(a.cwd,{includeBytes:true});assert.deepEqual(Buffer.from(raw.files.find(f=>f.path==='main.txt').bytes,'base64'),bytes);assert.match(raw.files.find(f=>f.path==='main.txt').text,/^\ufeff/);
 await f.finish(a,f.writeResult(a));assert.equal(f.r.tasks(f.id)[0].state,'reported');
 const c=f.candidates()[0];assert.deepEqual(f.r.workspaces.files.read(c.changes.find(c=>c.path==='main.txt').afterBlob),bytes);
 const next=f.active().find(a=>a.purpose==='coordinate');await f.finish(next,f.plan([f.request()],next));
 assert.equal(f.r.tasks(f.id)[0].state,'accepted');const path=f.row().workspaces[0].path;assert.deepEqual(readFileSync(join(path,'main.txt')),bytes);assert.equal(statSync(join(path,'main.txt')).mode&0o777,0o755);assert.equal(readFileSync(join(path,'empty.txt')).length,0);
});

test('candidate validation rejects changed sensitive binary symlink and oversized files without skipping any',async t=>{
 const f=await writeFixture(t);const path=f.row().workspaces[0].path,base=workspaceSnapshot(path);
 const cases=[['secret.key',()=>writeFileSync(join(path,'secret.key'),'private')],['binary',()=>writeFileSync(join(path,'binary'),Buffer.from([1,0,2]))],['large',()=>writeFileSync(join(path,'large'),'x'.repeat(1024*1024+1))],['link',()=>symlinkSync('main.txt',join(path,'link'))]];
 const {unlinkSync}=await import('node:fs');for(const [name,create] of cases){create();assert.throws(()=>workspaceChanges(base,workspaceSnapshot(path)),/大文件|敏感或二进制/);unlinkSync(join(path,name));}
 mkdirSync(join(path,'nested'));symlinkSync(join(path,'nested'),join(path,'alias'));assert.throws(()=>f.r.workspaces.files.apply(path,{path:'alias/file',before:null,after:{kind:'file',mode:0o644,hash:'x'},afterBlob:'x'}));
});

test('legitimate 100 character member identities are granted and parent symlinks never gain authority',async t=>{
 const {defaultMembers}=await import('../packages/god-workflow/room/team.mjs'),{createRoomWorkspace}=await import('../packages/god-core/workspaces.mjs');
 const members=defaultMembers();members[1].memberId='a'.repeat(100);const f=await writeFixture(t,{members}),coord=f.active()[0];await f.finish(coord,f.plan([f.writeTask('long-id',{memberId:members[1].memberId})]));const a=f.active().find(a=>a.mode==='write');assert.ok(a?.turnId);
 const outside=join(f.dir,'outside');mkdirSync(outside);symlinkSync(outside,dirname(roomWorkspacePath(f.config,f.id,'evil',0)));assert.throws(()=>createRoomWorkspace(f.config,f.id,'evil',0,f.repo,f.row().workspaces[0].base));assert.equal((await import('node:fs')).readdirSync(outside).length,0);
});

test('workspace intent creation rolls back its claims atomically on Store failure',async t=>{
 const f=await writeFixture(t),create=f.w.db.create.bind(f.w.db);f.w.db.create=(kind,data)=>{if(kind==='roomIntegration')throw Error('intent storage failed');return create(kind,data);};
 assert.throws(()=>f.r.workspaces.intent(f.row(),{kind:'member_baseline'},['test-atomic-claim']),/storage failed/);assert.equal(f.w.db.ownership.get('test-atomic-claim'),undefined);f.w.db.create=create;
});

test('member baseline partial write retains original intent and recovery never overwrites third party content',async t=>{
 const f=await writeFixture(t);let c=f.active()[0];await f.finish(c,f.plan([f.writeTask()]));let a=f.active().find(a=>a.mode==='write');writeFileSync(join(a.cwd,'a.txt'),'a');writeFileSync(join(a.cwd,'b.txt'),'b');await f.finish(a,f.writeResult(a));
 const candidate=f.candidates()[0],intent=f.r.integrations.request(f.row(),[candidate.id],f.r.integrations.basis(f.row()));f.r.integrations.apply(intent.id);
 // New developer workspace starts from Git and applies the saved integration snapshot.
 for(const coord of f.active().filter(a=>a.purpose==='coordinate'))await f.finish(coord,f.plan([],coord));
 const apply=f.r.workspaces.files.apply.bind(f.r.workspaces.files);let count=0;f.r.workspaces.files.apply=(...args)=>{apply(...args);if(++count===1)throw Error('baseline crash');};
 f.w.db.atomic(()=>f.r.append(f.row(),'next task','next-task'));await f.w.schedule(f.id);await f.w.idle();c=f.active().find(a=>a.purpose==='coordinate');await f.finish(c,f.plan([f.writeTask('second',{memberId:'developer-two'})],c));f.r.workspaces.files.apply=apply;
 const pending=f.w.db.all('roomIntegration').find(i=>i.kind==='member_baseline'&&i.state==='unknown');assert.ok(pending);const path=join(pending.path,'a.txt');writeFileSync(path,'manual');assert.throws(()=>f.r.workspaces.recoverIntent(pending.id),/第三种内容/);assert.equal(readFileSync(path,'utf8'),'manual');
 writeFileSync(path,'a');f.r.workspaces.recoverIntent(pending.id);assert.equal(readFileSync(join(pending.path,'b.txt'),'utf8'),'b');assert.equal(f.w.db.get('roomIntegration',pending.id).state,'completed');
});

test('recovery regrants exact saved member root before native read and refuses a missing original workspace',async t=>{
 const f=await writeFixture(t),coord=f.active()[0];await f.finish(coord,f.plan([f.writeTask()]));const a=f.active().find(a=>a.mode==='write');await f.r.fail(a.id,Object.assign(Error('lost response'),{uncertain:true}));
 // WeakMap grants are absent for a new process/config identity.
 f.w.config={...f.config};assert.equal(workbenchCwdAllowed(f.w.config,a.cwd),false);const agent=f.gateway.agents.get(a.backend),read=agent.read;
 agent.read=async(...args)=>{assert.ok(workbenchCwdAllowed(f.w.config,a.cwd));assert.equal(workbenchCwdAllowed(f.w.config,dirname(a.cwd)),false);return read(...args);};await f.r.inspectAttempt(f.w.db.get('attempt',a.id));assert.equal(f.w.db.get('attempt',a.id).state,'unknown');
 const {renameSync}=await import('node:fs');renameSync(a.cwd,a.cwd+'-missing');await assert.rejects(f.r.inspectAttempt(f.w.db.get('attempt',a.id)));renameSync(a.cwd+'-missing',a.cwd);
});

test('worktree creation response gap recovers the original exact Git identity without a second creation',async t=>{
 const f=await writeFixture(t,{approve:false}),recover=f.r.workspaces.recoverIntent.bind(f.r.workspaces);f.r.workspaces.recoverIntent=()=>{throw Error('crash after git worktree add');};
 await f.w.decide(f.id,{requestKey:'approve-create-gap',expectedRevision:f.row().revision,note:'approve design',approveImplementation:true});await f.w.idle();f.r.workspaces.recoverIntent=recover;
 const intent=f.w.db.all('roomIntegration').find(i=>i.kind==='workspace_init'&&i.state==='unknown');assert.ok(intent);assert.equal(f.row().workspaces.length,0);assert.ok(intent.claims.every(c=>f.w.db.ownership.valid(c.resource_key,'release',intent.id,c.generation)));
 recover(intent.id);assert.equal(f.row().workspaces[0].path,intent.path);assert.equal(f.row().workspaces[0].base,intent.base);assert.equal(f.w.db.get('roomIntegration',intent.id).state,'completed');assert.equal(readFileSync(join(intent.path,'main.txt'),'utf8'),'baseline\n');
});

test('changed source or stop request fences baseline recovery before Git or file effects',async t=>{
 const f=await writeFixture(t);for(const patch of [{sourceChanged:true},{stopRequested:true}]){f.r.update(f.id,patch);assert.throws(()=>f.r.workspaces.ensure(f.row()),/批准开发/);f.r.update(f.id,{sourceChanged:false,stopRequested:false});}assert.equal(f.row().workspaces.length,1);
});

test('constructing room file owner leaves an absent legacy state directory untouched',async t=>{
 const {RoomFiles}=await import('../packages/god-workflow/room/files.mjs');const {mkdtempSync,rmSync,existsSync,readdirSync}=await import('node:fs');const {tmpdir}=await import('node:os');
 const parent=mkdtempSync(join(tmpdir(),'room-lazy-state-'));t.after(()=>rmSync(parent,{recursive:true,force:true}));const stateDir=join(parent,'not-created');
 const files=new RoomFiles({stateDir});assert.ok(files);assert.equal(existsSync(stateDir),false);assert.deepEqual(readdirSync(parent),[]);
});

test('unknown coordinator preserves original directory session after scope narrows to a repository',async t=>{
 const {roomFixture}=await import('./fixtures/dark-room.mjs');const {projectQueryRoots}=await import('../src/readonly.mjs');
 const f=await roomFixture(t,{directory:true,directoryRoot:true});const first=await f.start();assert.equal(first.cwd,f.dir);
 await f.finish(first,f.plan([{type:'publish_document',kind:'analysis',summary:'scope',document:'complete analysis',repositories:[f.repo]}]));const current=f.active().find(a=>a.purpose==='coordinate');assert.equal(current.sessionId,first.sessionId);assert.equal(current.cwd,f.dir);assert.deepEqual(current.queryRoots,[f.repo]);
 await f.r.fail(current.id,Object.assign(Error('lost terminal event'),{uncertain:true}));f.w.config={...f.config};f.r.recover();const thread=f.threads.get(current.sessionId),turn=thread.turns.at(-1);thread.status.type='idle';turn.status='completed';turn.items=[{type:'agentMessage',text:JSON.stringify(f.plan([],f.w.db.get('attempt',current.id)))}];
 const agent=f.gateway.agents.get(current.backend),read=agent.read;agent.read=async(...args)=>{assert.ok(workbenchCwdAllowed(f.w.config,f.dir));const ctx=f.r.context(current.sessionId);assert.deepEqual(ctx.queryRoots,[f.repo]);assert.throws(()=>projectQueryRoots(ctx.queryCwd,{operation:'read',path:'../outside.txt'},ctx.queryRoots));return read(...args);};
 await f.r.inspectAttempt(f.w.db.get('attempt',current.id));await f.w.idle();assert.equal(f.w.db.get('attempt',current.id).state,'completed');assert.equal(f.store.runRecord(current.runId).executionEnded,true);assert.equal(f.calls.filter(c=>c.method==='create').length,1);
});

test('original null-repository scope member can be inspected after another result adopts the scope',async t=>{
 const {roomFixture}=await import('./fixtures/dark-room.mjs');const f=await roomFixture(t,{directory:true,directoryRoot:true,concurrency:2}),first=await f.start();
 await f.finish(first,f.plan([f.task()]));const member=f.active().find(a=>a.roomTaskId);assert.equal(member.repoIndex,null);assert.equal(member.cwd,f.dir);
 f.w.db.atomic(()=>f.r.append(f.row(),'independent scope evidence','scope-evidence'));await f.w.schedule(f.id);await f.w.idle();const coord=f.active().find(a=>a.purpose==='coordinate');
 await f.finish(coord,f.plan([{type:'publish_document',kind:'analysis',summary:'scope',document:'complete analysis',repositories:[f.repo]}],coord));
 await f.r.fail(member.id,Object.assign(Error('lost member completion'),{uncertain:true}));f.w.config={...f.config};const thread=f.threads.get(member.sessionId),turn=thread.turns.at(-1);thread.status.type='idle';turn.status='completed';turn.items=[{type:'agentMessage',text:JSON.stringify(f.memberResult(member))}];
 assert.deepEqual(f.r.context(member.sessionId).queryRoots,[f.repo]);await f.r.inspectAttempt(f.w.db.get('attempt',member.id));await f.w.idle();assert.equal(f.w.db.get('attempt',member.id).state,'completed');assert.equal(f.store.runRecord(member.runId).executionEnded,true);
 const saved=f.r.sessions.get(member);f.store.db.prepare('UPDATE wb_room_sessions SET cwd=? WHERE binding_key=?').run(f.repo,saved.binding_key);assert.throws(()=>f.r.authorizeAttempt(member),/登记不匹配/);
});

test('case-distinct legal member IDs obtain separate real worktrees on the host filesystem',async t=>{
 const {defaultMembers}=await import('../packages/god-workflow/room/team.mjs');const {realpathSync,statSync}=await import('node:fs');const members=defaultMembers();members.push({...members[1],memberId:'Developer'});
 const f=await writeFixture(t,{members}),coord=f.active()[0];await f.finish(coord,f.plan([f.writeTask(),f.writeTask('upper-case-member',{memberId:'Developer'})]));
 const writes=f.active().filter(a=>a.mode==='write');assert.equal(writes.length,2);assert.ok(writes.every(a=>a.turnId));assert.deepEqual(new Set(writes.map(a=>a.memberId)),new Set(['developer','Developer']));
 assert.notEqual(realpathSync(writes[0].cwd),realpathSync(writes[1].cwd));assert.notEqual(statSync(writes[0].cwd).ino,statSync(writes[1].cwd).ino);assert.notEqual(writes[0].cwd.toLowerCase(),writes[1].cwd.toLowerCase());
 writeFileSync(join(writes[0].cwd,'private.txt'),'first');assert.equal((await import('node:fs')).existsSync(join(writes[1].cwd,'private.txt')),false);assert.equal(f.w.db.all('roomIntegration').some(i=>i.kind==='member_baseline'&&i.state==='unknown'),false);
});
