import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync, symlinkSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Runs } from '../src/runs.mjs';
import { workspaceSnapshot, workspaceChanges } from '../src/workspace.mjs';

function fixture(t) {
  const root = mkdtempSync('/tmp/god-collaboration-foundation-'), project = join(root, 'project'); mkdirSync(project); mkdirSync(join(project, 'child')); mkdirSync(join(root, 'other'));
  const config = { projects: { p: project, alias: project, child: join(project, 'child'), other: join(root, 'other') }, maxConcurrentRuns: 4, maxConcurrentPerAgent: 4 };
  let store = new Store(join(root, 'state'), config);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { project, config, get store() { return store; }, reopen() { store.close(); store = new Store(join(root, 'state'), config); }, runs: () => new Runs({ store, config, messenger: {}, log() {} }) };
}
test('collaboration persistence: CAS, unique topic/member, immutable inspection policy and no ordinary takeover', t => {
  const f = fixture(t), s = f.store;
  const c = s.createCollaboration({ id: 'c', target: { chatId: 'dm', topicId: 'topic', rootMessageId: 'root' }, project: 'p' });
  const next = s.updateCollaboration(c.id, c.revision, { state: 'paused' });
  assert.throws(() => s.updateCollaboration(c.id, c.revision, { state: 'executing' }));
  assert.throws(() => s.createCollaboration({ id: 'other', target: c.target }));
  s.addCollaborationMember(c.id, 'native', 'inspect', 'discuss');
  assert.equal(s.threadMode('native'), 'inspect');
  assert.throws(() => s.bind('dm', 'native'), /协作/);
  assert.throws(() => s.addCollaborationMember(c.id, 'native', 'write', 'execute'));
  s.addCollaborationMember(c.id, 'writer', 'write', 'execute');
  assert.throws(() => s.bind('dm', 'writer'), /协作/);
  const ticket = s.collaborationTicket(); f.reopen();
  assert.equal(f.store.collaboration('c').revision, next.revision);
  assert.equal(f.store.threadMode('native'), 'inspect');
  assert.equal(f.store.collaborationMembers('c').length, 2);
  assert.equal(f.store.collaborationTicket(), ticket + 1);
});
test('project qualification covers aliases, nested directories, external unknowns and stage gaps', t => {
  const f = fixture(t), r = f.runs();
  f.store.createCollaboration({ id: 'c', project: 'alias', state: 'waiting_project', projectTicket: f.store.collaborationTicket() });
  assert.equal(r.projectAllowed({ project: 'p', source: 'task' }), false);
  assert.equal(r.projectAllowed({ project: 'child', source: 'chat' }), false);
  assert.equal(r.projectAllowed({ project: 'other', source: 'task' }), true);
  const external = r.create({ source: 'chat', external: true, project: 'p', state: 'unknown' });
  const own = { id: 'mine', source: 'collaboration', collaborationId: 'c', project: 'p', backend: 'codex', protected: true };
  assert.equal(r.projectAllowed(own), false);
  f.store.updateRun(external.id, { executionEnded: true });
  assert.equal(r.projectAllowed(own), true);
  assert.equal(r.projectAllowed({ source: 'chat', project: 'p' }), false, 'stage gap retains reservation');
  assert.equal(r.projectAllowed({ source: 'collaboration', project: 'p', access: 'inspect' }), true);
  const c = f.store.collaboration('c'); f.store.updateCollaboration(c.id, c.revision, { projectTicket: null });
  assert.equal(r.projectAllowed({ source: 'chat', project: 'p' }), true);
});
test('existing run completes before collaboration; blocked work retains normal queue cancellation', async t => {
  const f = fixture(t), r = f.runs(), calls = [];
  const active = r.create({ project: 'p', backend: 'codex', source: 'chat' });
  await r.schedule(active, async () => calls.push('old')).done;
  f.store.createCollaboration({ id: 'c', project: 'p', projectTicket: f.store.collaborationTicket() });
  const mine = r.create({ project: 'p', backend: 'claude', source: 'collaboration', collaborationId: 'c', protected: true });
  const job = r.schedule(mine, async () => calls.push('collaboration'));
  assert.equal(job.queued, true); assert.deepEqual(calls, ['old']);
  const other = r.create({ project: 'p', backend: 'codex', source: 'task' });
  const queued = r.schedule(other, async () => calls.push('wrong'));
  r.cancel(other.id); await assert.rejects(queued.done, /取消/);
  r.finish(active.id, 'completed'); await job.done;
  assert.deepEqual(calls, ['old', 'collaboration']);
});
test('workspace versions include dirty, untracked and chmod changes without touching repository', t => {
  const { project } = fixture(t);
  execFileSync('git', ['init', '-q', project]);
  writeFileSync(join(project, '.gitignore'), 'ignored\n');
  mkdirSync(join(project, 'build')); writeFileSync(join(project, 'build/source.js'), 'first\n');
  execFileSync('git', ['-C', project, 'add', '.']);
  const initial = workspaceSnapshot(project);
  writeFileSync(join(project, 'build/source.js'), 'second\n');
  writeFileSync(join(project, 'new.js'), 'new\n');
  writeFileSync(join(project, 'ignored'), 'not versioned');
  const next = workspaceSnapshot(project), change = JSON.parse(workspaceChanges(initial, next));
  assert.notEqual(initial.id, next.id);
  assert.deepEqual(change.changes.map(x => x.path), ['build/source.js', 'new.js']);
  chmodSync(join(project, 'new.js'), 0o755); assert.notEqual(workspaceSnapshot(project).id, next.id);
});
test('sensitive and link changes invalidate a version and cannot be accepted as complete review evidence', t => {
  const { project } = fixture(t);
  writeFileSync(join(project, 'secret.key'), 'private');
  symlinkSync('secret.key', join(project, 'link'));
  const first = workspaceSnapshot(project);
  assert.equal(first.files.find(x => x.path === 'secret.key').text, undefined);
  writeFileSync(join(project, 'secret.key'), 'different');
  const second = workspaceSnapshot(project);
  assert.notEqual(first.id, second.id); assert.throws(() => workspaceChanges(first, second), /无法完整审查/);
  unlinkSync(join(project, 'link')); symlinkSync('elsewhere', join(project, 'link'));
  const third = workspaceSnapshot(project); assert.notEqual(second.id, third.id); assert.throws(() => workspaceChanges(second, third), /无法完整审查/);
});
test('empty, deleted and oversized workspace evidence is explicit', t => {
  const { project } = fixture(t), empty = workspaceSnapshot(project);
  assert.deepEqual(JSON.parse(workspaceChanges(empty, empty)).changes, []);
  writeFileSync(join(project, 'a'), 'a'); const one = workspaceSnapshot(project);
  unlinkSync(join(project, 'a')); assert.equal(JSON.parse(workspaceChanges(one, workspaceSnapshot(project))).changes[0].after, null);
  writeFileSync(join(project, 'huge'), 'a'.repeat(1024 * 1024 + 1)); const large=workspaceSnapshot(project);assert.equal(large.files.find(f=>f.path==='huge').text,undefined);assert.throws(()=>workspaceChanges(empty,large),/大文件发生变更/);
  writeFileSync(join(project,'huge'),Buffer.alloc(32*1024*1024+1));assert.throws(()=>workspaceSnapshot(project),/32 MiB/);
});

test('package and cloud credential files never enter clear-text snapshots or review evidence', t => {
  const { project } = fixture(t);
  for (const name of ['.npmrc', '.pypirc', '.netrc', 'auth.json']) writeFileSync(join(project, name), 'FAKE_BEFORE');
  const before = workspaceSnapshot(project);
  assert.doesNotMatch(JSON.stringify(before), /FAKE_BEFORE/);
  writeFileSync(join(project, '.npmrc'), '//registry.invalid/:_authToken=FAKE_AFTER');
  const after = workspaceSnapshot(project); assert.doesNotMatch(JSON.stringify(after), /FAKE_AFTER/);
  assert.throws(() => workspaceChanges(before, after), /无法完整审查/);
});
test('deleting an entire tracked directory remains complete deletion evidence', t => {
  const { project } = fixture(t); execFileSync('git', ['init', '-q', project]);
  mkdirSync(join(project, 'tracked')); writeFileSync(join(project, 'tracked/a.js'), 'before');
  execFileSync('git', ['-C', project, 'add', '.']); const before = workspaceSnapshot(project);
  rmSync(join(project, 'tracked'), { recursive: true });
  assert.equal(JSON.parse(workspaceChanges(before, workspaceSnapshot(project))).changes[0].after, null);
});

test('collaboration schema migration rolls back atomically and preserves ordinary routes', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = mkdtempSync('/tmp/god-collab-migration-'), config = { projects: { p: root } };
  let store = new Store(join(root, 'state'), config); store.bind('dm', 'ordinary'); store.close();
  const db = new DatabaseSync(join(root, 'state/gateway.sqlite'));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  db.exec('DROP TABLE collaboration_members; DROP TABLE collaborations; DROP TABLE inspection_sessions; CREATE VIEW collaboration_members AS SELECT 1 AS collaboration_id;');
  assert.throws(() => new Store(join(root, 'state'), config));
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='collaborations'").get(), undefined);
  assert.equal(db.prepare('SELECT thread_id FROM routes WHERE chat_id=?').get(JSON.stringify(['feishu','legacy','private','dm',''])).thread_id, 'ordinary');
  db.exec('DROP VIEW collaboration_members');
  store = new Store(join(root, 'state'), config); assert.equal(store.binding('dm'), 'ordinary'); assert.deepEqual(store.collaborationRecords(), []); store.close();
});

test('failed group observation uses its canonical project and never blocks an unrelated project',async t=>{
  const {managementFixture}=await import('./fixtures/management.mjs');const f=managementFixture(t);
  const aDir=join(f.dir,'project-a'),bDir=join(f.dir,'project-b');mkdirSync(aDir);mkdirSync(bDir);f.config.projects.p=aDir;f.config.projects.q=bDir;
  const a=await f.add('codex','p'),aTarget=f.bindTopic(a,'a-group');
  f.gateway.agentFor(a.id).read=async()=>{throw new Error('unavailable A session');};
  f.store.createCollaboration({id:'b-owner',project:'q',scope:f.dmScope,state:'waiting_project',projectTicket:f.store.collaborationTicket()});
  await f.gateway.collaborations.observeProject('q');
  assert.equal(f.store.runRecords().some(row=>row.sessionId===a.id&&row.project==='q'),false);
  const b=f.gateway.runs.create({source:'collaboration',collaborationId:'b-owner',project:'q',backend:'codex',target:f.dmScope.target,protected:true});
  assert.equal(f.gateway.runs.projectAllowed(b),true);let ran=false;await f.gateway.runs.schedule(b,async()=>{ran=true;}).done;assert.equal(ran,true);f.gateway.runs.finish(b.id,'completed');
  f.store.createCollaboration({id:'a-owner',project:'p',scope:{type:'group',chatId:aTarget.chatId,target:aTarget},state:'waiting_project',projectTicket:f.store.collaborationTicket()});
  await f.gateway.collaborations.observeProject('p');
  const unknown=f.store.runRecords().find(row=>row.sessionId===a.id&&row.observation&&!row.executionEnded);
  assert.equal(unknown.project,'p');assert.equal(unknown.state,'unknown');
  assert.equal(f.gateway.runs.projectAllowed({source:'collaboration',collaborationId:'a-owner',project:'p',protected:true}),false);
});

test('large unchanged files stay in the full identity without blocking small changes; tail and mode changes cannot pass review',t=>{
 const {project}=fixture(t),file=join(project,'generated.pb.go'),bytes=Buffer.alloc(1024*1024+7,65);writeFileSync(file,bytes);
 const before=workspaceSnapshot(project);assert.equal(before.files[0].textOmitted,'large_file');assert.equal(before.files[0].text,undefined);assert.deepEqual(JSON.parse(workspaceChanges(before,workspaceSnapshot(project))).changes,[]);
 writeFileSync(join(project,'small.go'),'small change');const small=workspaceSnapshot(project);assert.deepEqual(JSON.parse(workspaceChanges(before,small)).changes.map(f=>f.path),['small.go']);
 bytes[bytes.length-1]=66;writeFileSync(file,bytes);const changed=workspaceSnapshot(project);assert.notEqual(changed.id,small.id);assert.throws(()=>workspaceChanges(small,changed),/大文件发生变更/);
 chmodSync(file,0o755);const mode=workspaceSnapshot(project);assert.notEqual(mode.id,changed.id);assert.throws(()=>workspaceChanges(changed,mode),/大文件发生变更/);
 unlinkSync(file);assert.throws(()=>workspaceChanges(mode,workspaceSnapshot(project)),/大文件发生变更/);
});

test('the 1 MiB text boundary remains reviewable and fingerprint identity is independent of text retention',t=>{
 const {project}=fixture(t);writeFileSync(join(project,'exact'),Buffer.alloc(1024*1024,65));const s=workspaceSnapshot(project);assert.equal(s.files[0].text.length,1024*1024);assert.equal(s.files[0].textOmitted,undefined);
});

test('an empty ancestor Git placeholder does not turn an ordinary project into a Git project', t => {
  const { project } = fixture(t);
  mkdirSync(join(project, '../.git'));
  writeFileSync(join(project, 'local.txt'), 'synthetic content');
  const snapshot = workspaceSnapshot(project);
  assert.deepEqual(snapshot.files.map(file => file.path), ['local.txt']);
  assert.equal(snapshot.files[0].text, 'synthetic content');
});

test('a damaged Git marker cannot silently fall back, even when another Git root is above it', t => {
  const { project } = fixture(t);
  execFileSync('git', ['init', '-q', project]);
  const nested = join(project, 'child');
  mkdirSync(join(nested, '.git'));
  writeFileSync(join(nested, 'local.txt'), 'synthetic content');
  assert.throws(() => workspaceSnapshot(nested), /Git 文件清单查询失败/);
  writeFileSync(join(nested, '.git', 'HEAD'), 'invalid metadata\n');
  mkdirSync(join(nested, 'nested'));
  assert.throws(() => workspaceSnapshot(join(nested, 'nested')), /Git 文件清单查询失败/);
});

test('linked worktrees keep the real Git listing and ignored files stay out', t => {
  const { project } = fixture(t);
  const git = (...args) => execFileSync('git', ['-C', project, ...args],{stdio:'pipe'});
  git('init','-q');
  writeFileSync(join(project,'.gitignore'),'ignored.txt\n');
  git('add','.gitignore');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture');
  const linked=join(project,'../linked');
  git('worktree','add','--detach',linked);
  writeFileSync(join(linked,'ignored.txt'),'unreviewed generated content');
  writeFileSync(join(linked,'visible.txt'),'synthetic content');
  assert.deepEqual(workspaceSnapshot(linked).files.map(file=>file.path),['.gitignore','visible.txt']);
});
