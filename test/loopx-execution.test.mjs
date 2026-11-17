import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, symlinkSync, unlinkSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {stringify} from 'yaml';
import {quote} from 'shell-quote';
import {LoopxExecution} from '../packages/god-workflow/loopx-execution.mjs';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'god-execution-test-')));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const stateDir = join(root, 'state'), cwd = join(root, 'repo'); mkdirSync(stateDir); mkdirSync(cwd); writeFileSync(join(cwd, 'code.txt'), 'approved code');
  assert.equal(spawnSync('git', ['init', '-q', cwd]).status, 0);
  writeFileSync(join(cwd, '.git', 'HEAD'), 'ref: refs/heads/fixture\n');
  writeFileSync(join(cwd, '.git', 'refs', 'heads', 'fixture'), 'a'.repeat(40) + '\n');
  const rows = new Map(), artifacts = [], now = 1800000000000;
  const d = {id: 'delivery', sourceId: 'source', snapshotId: 'snapshot', materialDigest: 'materials', sourceBindingRevision: 1, authGeneration: 1, ownershipGeneration: 1, sourceKey: 'source-key', active: true, activeAttemptId: 'attempt', stage: 'develop', repositories: ['/source/repo'], workspaces: [{root: '/source/repo', path: cwd, base: 'a'.repeat(40)}], decisions: ['approved']};
  const a = {id: 'attempt', generation: 1, deliveryId: d.id, stage: 'develop', mode: 'write', active: true, sessionId: 'parent', turnId: 'turn', backend: 'codex', snapshotId: d.snapshotId, materialDigest: d.materialDigest};
  rows.set('attempt:attempt', a); rows.set('snapshot:snapshot', {fact: {body: 'approved requirement'}});
  artifacts.push({id: 'design', valid: true, stage: 'design', snapshotId: 'snapshot', text: 'approved design', repoIndex: 0});
  let items = [], review;
  const parent = {id: 'parent', status: {type: 'idle'}, turns: [{id: 'turn', status: 'completed'}]};
  const agent = {read: async () => parent, executionItems: async () => items, executionReview: async (_, childId) => {if (childId === 'reviewer') return review; const copy = structuredClone(review); copy.thread.id = childId; copy.turn.id = 'spec-turn'; try {const report = JSON.parse(copy.items.at(-1).text); report.axis = 'spec'; copy.items.at(-1).text = JSON.stringify(report);} catch {} return copy;}};
  const reviewSkillPath=join(root,'review-skill.md');writeFileSync(reviewSkillPath,'Full independent standards/spec review.');
  const w = {config: {stateDir,workbench:{reviewSkillPath}}, g: {agents: new Map([['codex', agent]])}, db: {get: (kind,id) => rows.get(`${kind}:${id}`), create: (kind,value) => {const result = {id: `artifact-${rows.size}`, ...value}; rows.set(`${kind}:${result.id}`, result); artifacts.push(result); return result;}, ownership: {valid: () => true}}, row: () => d, update: (_, patch) => Object.assign(d, patch), artifacts: () => artifacts, guard: () => assert(d.active), sourceIdentity: () => {}, validateCommands: commands => assert(commands.every(argv => Array.isArray(argv) && argv.length && argv.every(s => typeof s === 'string' && s)))};
  const controlCommand = ['/usr/bin/node', '/app/god.mjs'], execution = new LoopxExecution(w, {controlCommand, now: () => now});
  const prepared = execution.prepare(d, a);
  const data = {schema: 'loopx-plan/v1', source: prepared.sourcePath, status: 'ready', slices: [{id: 'P-001', status: 'pending', depends: []}], god_checks: [{id: 'unit', repoIndex: 0, argv: ['node', '--test', 'unit.mjs']}]};
  const body = '\n## P-001 Implement\n\n> writes: code.txt\n> anchors: requirement\n> architecture: existing owner\n> acceptance: approved requirement implemented\n> verify: node unit tests\n';
  const save = () => writeFileSync(prepared.planPath, `---\n${stringify(data)}---\n${body}`);
  save();
  const cmd = (id, argv, extra = {}) => ({id, type: 'commandExecution', command: quote(['/bin/zsh', '-lc', quote(argv)]), cwd, status: 'completed', exitCode: 0, aggregatedOutput: 'passed', startedAtMs: now + 3, completedAtMs: now + 4, ...extra});
  const ready = () => {
    const checkpoint = execution.checkpoint(d.id, {attemptId: a.id});
    data.status = 'complete'; data.slices[0].status = 'done'; save();
    items = [cmd('checkpoint', [...controlCommand, 'execution', 'checkpoint', '--delivery', d.id, '--attempt', a.id], {aggregatedOutput: JSON.stringify(checkpoint), startedAtMs: now - 1, completedAtMs: now + 1}), cmd('check', data.god_checks[0].argv), {type: 'subAgentActivity', kind: 'started', agentThreadId: 'reviewer', agentPath: '/root/reviewer', startedAtMs: now + 5}, {type: 'subAgentActivity', kind: 'started', agentThreadId: 'spec-reviewer', agentPath: '/root/spec-reviewer', startedAtMs: now + 5}];
    review = {thread: {status: {type: 'idle'}, id: 'reviewer', parentThreadId: 'parent', cwd, createdAtMs: now + 5}, firstTurn: {id: 'review-turn', startedAtMs: now + 5}, turn: {id: 'review-turn', status: 'completed', startedAtMs: now + 5}, items: [{type: 'agentMessage', text: JSON.stringify({kind: 'god-review', axis: 'standards', verdict: 'pass', findings: [], codeSnapshots: checkpoint.codeSnapshots, ...(checkpoint.acceptancePlanDigest ? {acceptancePlanDigest: checkpoint.acceptancePlanDigest} : {})})}]};
    return checkpoint;
  };
  return {root, d, a, w, parent, execution, prepared, data, save, ready, cmd, cwd, now, get items() {return items;}, get review() {return review;}, complete: cp => execution.complete(d.id, {attemptId: a.id, checkpointId: cp.checkpointId})};
}

test('prepares private stable data and accepts native commands plus independent review', async t => {
  const f = fixture(t), initial = f.prepared;
  assert.equal(statSync(initial.dir).mode & 0o777, 0o700); assert.equal(statSync(initial.sourcePath).mode & 0o777, 0o600);
  f.d.revision = 99; assert.deepEqual(f.execution.prepare(f.d, f.a).basis, initial.basis);
  const cp = f.ready(), result = await f.complete(cp), receipt = await f.execution.accept(f.d, f.a, result.receiptId);
  assert.equal(receipt.commands[0].itemId, 'check'); assert.equal(receipt.reviews[0].threadId, 'reviewer');
  f.d.stopRequested = true; f.d.sourceChanged = true;
  assert.equal((await f.execution.accept(f.d, f.a, result.receiptId)).id, result.receiptId);
});

for (const [name, change] of [
  ['forged successful summary', f => f.items.splice(1, 1, {type: 'agentMessage', text: '{"exitCode":0}'})],
  ['old command before checkpoint', f => f.items.unshift(f.items.splice(1, 1)[0])],
  ['wrong command cwd', f => {f.items[1].cwd = '/elsewhere';}],
  ['failed native command', f => {f.items[1].exitCode = 1;}],
  ['later failure cannot reuse earlier pass', f => f.items.splice(2, 0, {...f.items[1], id: 'failed-check', exitCode: 1})],
  ['running command', f => {f.items[1].status = 'inProgress';}],
  ['shell operators', f => {f.items[1].command = 'node --test unit.mjs; true';}],
  ['environment expansion', f => {f.items[1].command = 'node --test $TEST_FILE';}],
  ['wrong checkpoint receipt', f => {f.items[0].aggregatedOutput = 'checkpoint from an older run';}],
  ['old reviewer creation', f => {f.review.thread.createdAtMs = f.now - 100;}],
  ['old reviewer first turn', f => {f.review.firstTurn.startedAtMs = f.now - 100;}],
  ['unrelated reviewer', f => {f.review.thread.parentThreadId = 'other-parent';}],
  ['reviewer wrong cwd', f => {f.review.thread.cwd = '/elsewhere';}],
  ['reviewer file change', f => f.review.items.unshift({type: 'fileChange'})],
  ['reviewer spawns nested worker', f => f.review.items.unshift({type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['nested']})],
  ['reviewer still running', f => {f.review.latestTurn = {status: 'inProgress'};}],
  ['review has Important finding', f => {const report = JSON.parse(f.review.items[0].text); report.findings = [{severity: 'Important', text: 'bug'}]; f.review.items[0].text = JSON.stringify(report);}],
  ['review wrong code snapshot', f => {const report = JSON.parse(f.review.items[0].text); report.codeSnapshots = ['wrong']; f.review.items[0].text = JSON.stringify(report);}],
  ['worker summary is not review', f => {f.review.items[0].text = 'done and tested';}],
  ['changed code', f => writeFileSync(join(f.cwd, 'code.txt'), 'changed')],
  ['changed check specification', f => {f.data.god_checks[0].argv.push('--changed'); f.save();}],
  ['stopped execution', f => {f.d.stopRequested = true;}],
  ['changed adopted basis', f => {f.d.decisions.push('new decision');}],
]) test(`rejects ${name}`, async t => {const f = fixture(t), cp = f.ready(); change(f); await assert.rejects(f.complete(cp));});

for (const [name, change] of [
  ['wrong schema', f => {f.data.schema = 'other'; f.save();}],
  ['wrong source', f => {f.data.source = '/other'; f.save();}],
  ['empty slices', f => {f.data.slices = []; f.save();}],
  ['dependency cycle', f => {f.data.slices[0].depends = ['P-001']; f.save();}],
  ['unknown dependency', f => {f.data.slices[0].depends = ['P-002']; f.save();}],
  ['invalid slice status', f => {f.data.slices[0].status = 'approved'; f.save();}],
  ['missing checks', f => {f.data.god_checks = []; f.save();}],
  ['bad repo index', f => {f.data.god_checks[0].repoIndex = 1; f.save();}],
  ['missing metadata', f => writeFileSync(f.prepared.planPath, readFileSync(f.prepared.planPath, 'utf8').replace('> writes:', '> files:'))],
  ['duplicate YAML key', f => writeFileSync(f.prepared.planPath, readFileSync(f.prepared.planPath, 'utf8').replace('status: ready', 'status: ready\nstatus: complete'))],
  ['symlink plan', f => {const other = join(f.root, 'plan'); writeFileSync(other, readFileSync(f.prepared.planPath)); unlinkSync(f.prepared.planPath); symlinkSync(other, f.prepared.planPath);}],
  ['oversized plan', f => writeFileSync(f.prepared.planPath, 'x'.repeat(256 * 1024 + 1))],
]) test(`checkpoint rejects ${name}`, t => {const f = fixture(t); change(f); assert.throws(() => f.execution.checkpoint(f.d.id, {attemptId: f.a.id}));});

test('receipt cannot survive a later plan modification', async t => {const f = fixture(t), cp = f.ready(), result = await f.complete(cp); writeFileSync(f.prepared.planPath, readFileSync(f.prepared.planPath, 'utf8') + '\nchanged'); await assert.rejects(f.execution.accept(f.d, f.a, result.receiptId));});
test('receipt cannot survive a later code modification', async t => {const f = fixture(t), cp = f.ready(), result = await f.complete(cp); writeFileSync(join(f.cwd, 'code.txt'), 'changed'); await assert.rejects(f.execution.accept(f.d, f.a, result.receiptId));});
test('checkpoint cannot be reused across attempts', async t => {const f = fixture(t), cp = f.ready(); f.a.id = 'other'; await assert.rejects(f.complete(cp));});
test('changed source material file is rejected', t => {const f = fixture(t); writeFileSync(f.prepared.sourcePath, 'forged'); assert.throws(() => f.execution.checkpoint(f.d.id, {attemptId: f.a.id}));});
test('commands and review output remain bounded', async t => {const f = fixture(t), cp = f.ready(); f.items[1].aggregatedOutput = 'x'.repeat(20000); const {receiptId} = await f.complete(cp); const receipt = await f.execution.accept(f.d, f.a, receiptId); assert.equal(receipt.commands[0].output.text.length, 8192); assert.equal(receipt.commands[0].output.truncated, true);});

test('checkpoint rejects changed HEAD', t => {const f = fixture(t); writeFileSync(join(f.cwd, '.git', 'refs', 'heads', 'fixture'), 'b'.repeat(40) + '\n'); assert.throws(() => f.execution.checkpoint(f.d.id, {attemptId: f.a.id}));});
test('checkpoint rejects missing Git metadata', t => {const f = fixture(t); rmSync(join(f.cwd, '.git'), {recursive: true}); assert.throws(() => f.execution.checkpoint(f.d.id, {attemptId: f.a.id}));});
test('accept rejects late running child', async t => {const f = fixture(t), cp = f.ready(), result = await f.complete(cp); f.review.latestTurn = {status: 'inProgress'}; await assert.rejects(f.execution.accept(f.d, f.a, result.receiptId));});
test('accept rejects a later failed command', async t => {const f = fixture(t), cp = f.ready(), result = await f.complete(cp); f.items.push({...f.items[1], id: 'later-failure', exitCode: 1}); await assert.rejects(f.execution.accept(f.d, f.a, result.receiptId));});

test('both review axes are required', async t => {const f = fixture(t), cp = f.ready(); f.items.pop(); await assert.rejects(f.complete(cp));});

test('ordinary terminated worker before checkpoint is not mistaken for reviewer', async t => {const f = fixture(t), cp = f.ready(); f.items.unshift({type: 'subAgentActivity', kind: 'started', agentThreadId: 'old-worker', startedAtMs: f.now - 500}); const result = await f.complete(cp); assert(result.receiptId);});
test('unterminated worker before checkpoint blocks complete', async t => {const f = fixture(t), cp = f.ready(); f.items.unshift({type: 'subAgentActivity', kind: 'started', agentThreadId: 'old-worker', startedAtMs: f.now - 500}); const agent = f.w.g.agents.get('codex'), read = agent.executionReview; agent.executionReview = async (parent, child) => child === 'old-worker' ? {thread: {id: child, parentThreadId: parent}, turn: {status: 'inProgress'}} : read(parent, child); await assert.rejects(f.complete(cp));});
test('all repositories require checks', t => {const f = fixture(t); f.d.repositories.push('/second'); f.d.workspaces.push({...f.d.workspaces[0]}); f.execution.prepare(f.d, f.a); f.prepared.planPath = f.d.execution.planPath; f.data.source = f.d.execution.sourcePath; f.save(); assert.throws(() => f.execution.checkpoint(f.d.id, {attemptId: f.a.id}));});
test('complete detects changes while fetching native evidence', async t => {const f = fixture(t), cp = f.ready(), agent = f.w.g.agents.get('codex'), read = agent.executionItems; agent.executionItems = async (...args) => {writeFileSync(join(f.cwd, 'code.txt'), 'concurrent change'); return read(...args);}; await assert.rejects(f.complete(cp));});
test('prepare rejects a symlink in its private directory', t => {const f = fixture(t); const target = join(f.root, 'elsewhere'); mkdirSync(target); rmSync(f.prepared.dir, {recursive: true}); symlinkSync(target, f.prepared.dir); assert.throws(() => f.execution.prepare(f.d, f.a));});
test('prepare refuses to overwrite adopted source data', t => {const f = fixture(t); writeFileSync(f.prepared.sourcePath, 'changed'); assert.throws(() => f.execution.prepare(f.d, f.a));});

test('second-resolution creation time accepts same-second fresh reviewer', async t => {const f = fixture(t), cp = f.ready(); delete f.review.thread.createdAtMs; f.review.thread.createdAt = Math.floor((f.now + 5) / 1000); assert((await f.complete(cp)).receiptId);});
test('accept rejects reviewer follow-up turn', async t => {const f = fixture(t), cp = f.ready(), result = await f.complete(cp); f.review.turn.id = 'another-turn'; await assert.rejects(f.execution.accept(f.d, f.a, result.receiptId));});
test('accept rejects changed review report', async t => {const f = fixture(t), cp = f.ready(), result = await f.complete(cp); const report = JSON.parse(f.review.items[0].text); report.findings = [{severity: 'Important', text: 'new bug'}]; f.review.items[0].text = JSON.stringify(report); await assert.rejects(f.execution.accept(f.d, f.a, result.receiptId));});
test('accept rejects reviewer write then restore', async t => {const f = fixture(t), cp = f.ready(), result = await f.complete(cp); f.review.items.unshift({type: 'fileChange'}); await assert.rejects(f.execution.accept(f.d, f.a, result.receiptId));});
test('checkpoint rejects altered original baseline', t => {const f = fixture(t); writeFileSync(f.prepared.baselines[0].baselineFile, '{}'); assert.throws(() => f.execution.checkpoint(f.d.id, {attemptId: f.a.id}));});

function withAcceptance(f) {
  f.d.workflowContractVersion = 2; f.execution.prepare(f.d, f.a); f.prepared.planPath = f.d.execution.planPath; f.data.source = f.d.execution.sourcePath;
  writeFileSync(join(f.cwd, 'runner.mjs'), '// independent runner');
  writeFileSync(join(f.cwd, 'test-targets.json'), JSON.stringify({environment: 'test', targets: [{host: 'test.example', tenant: 'test', environment: 'test', job: 'job', serviceId: 'service', endpoint: 'https://test.example'}]}));
  f.data.god_acceptance = {'0': {reason: 'approved acceptance', commands: [{runner: 'runner.mjs', interpreter: 'node', args: ['--test'], environmentFile: 'test-targets.json', scenarios: [{id: 'happy', requirement: 'approved requirement', expected: {state: 'done'}}]}]}}; f.save();
}
test('v2 receipt binds normalized business acceptance from checkpoint', async t => {const f = fixture(t); withAcceptance(f); const cp = f.ready(), result = await f.complete(cp), receipt = await f.execution.accept(f.d, f.a, result.receiptId); assert.equal(receipt.acceptancePlanDigest, cp.acceptancePlanDigest); assert.equal(receipt.acceptancePlans[0].commands[0].runner, 'runner.mjs'); assert(receipt.acceptancePlans[0].commands[0].runnerHash);});
test('v2 requires acceptance for every repository', t => {const f = fixture(t); withAcceptance(f); delete f.data.god_acceptance; f.save(); assert.throws(() => f.execution.checkpoint(f.d.id, {attemptId: f.a.id}));});
test('business expected outcomes cannot change after checkpoint', async t => {const f = fixture(t); withAcceptance(f); const cp = f.ready(); f.data.god_acceptance[0].commands[0].scenarios[0].expected.state = 'anything'; f.save(); await assert.rejects(f.complete(cp));});
test('review must bind acceptance digest in v2', async t => {const f = fixture(t); withAcceptance(f); const cp = f.ready(), report = JSON.parse(f.review.items[0].text); delete report.acceptancePlanDigest; f.review.items[0].text = JSON.stringify(report); await assert.rejects(f.complete(cp));});

for (const [name, change] of [
  ['active thread', f => {f.parent.status.type = 'active';}],
  ['in-progress parent turn', f => {f.parent.turns[0].status = 'inProgress';}],
  ['active parent flag', f => {f.parent.active = true;}],
  ['newer completed turn', f => {f.parent.turns.unshift({id: 'newer-turn', status: 'completed'});}],
  ['missing parent turn', f => {f.parent.turns = [];}],
]) test(`accept rejects ${name}`, async t => {const f = fixture(t), cp = f.ready(), result = await f.complete(cp); change(f); await assert.rejects(f.execution.accept(f.d, f.a, result.receiptId));});
for (const [name, change] of [
  ['parent becomes active', f => {f.parent.status.type = 'active';}],
  ['parent starts newer turn', f => {f.parent.turns.unshift({id: 'newer-turn', status: 'completed'});}],
]) test(`accept rechecks after native evidence: ${name}`, async t => {const f = fixture(t), cp = f.ready(), result = await f.complete(cp); const agent = f.w.g.agents.get('codex'), read = agent.executionReview; agent.executionReview = async (...args) => {const evidence = await read(...args); change(f); return evidence;}; await assert.rejects(f.execution.accept(f.d, f.a, result.receiptId));});
test('accept only reads parent facts and never resumes it', async t => {const f = fixture(t), cp = f.ready(), result = await f.complete(cp), agent = f.w.g.agents.get('codex'); const calls = []; agent.read = async (...args) => {calls.push(args); return f.parent;}; agent.resume = () => assert.fail('must not resume'); await f.execution.accept(f.d, f.a, result.receiptId); assert.deepEqual(calls, [['parent', true], ['parent', true]]);});
test('accept rejects initially active parent before reading mutable native evidence', async t => {const f = fixture(t), cp = f.ready(), result = await f.complete(cp), agent = f.w.g.agents.get('codex'), items = agent.executionItems; f.parent.status.type = 'active'; agent.executionItems = async (...args) => {f.parent.status.type = 'idle'; return items(...args);}; await assert.rejects(f.execution.accept(f.d, f.a, result.receiptId));});

test('real seconds-resolution thread and first turn accept same-second fresh spawn', async t => {
 const f=fixture(t), cp=f.ready();
 delete f.review.thread.createdAtMs;f.review.thread.createdAt=Math.floor((f.now+5)/1000);
 delete f.review.firstTurn.startedAtMs;f.review.firstTurn.startedAt=Math.floor((f.now+5)/1000);
 assert((await f.complete(cp)).receiptId);
});
test('seconds-resolution first turn from previous second is rejected', async t => {
 const f=fixture(t), cp=f.ready();
 delete f.review.thread.createdAtMs;f.review.thread.createdAt=Math.floor((f.now+5)/1000);
 delete f.review.firstTurn.startedAtMs;f.review.firstTurn.startedAt=Math.floor(f.now/1000)-1;
 await assert.rejects(f.complete(cp),/新完成会话/);
});
test('rounded seconds do not override millisecond spawn before checkpoint', async t => {
 const f=fixture(t),cp=f.ready();
 delete f.review.thread.createdAtMs;f.review.thread.createdAt=Math.floor((f.now+5)/1000);
 delete f.review.firstTurn.startedAtMs;f.review.firstTurn.startedAt=Math.floor((f.now+5)/1000);
 f.items.find(i=>i.agentThreadId==='reviewer').startedAtMs=f.now;
 await assert.rejects(f.complete(cp),/新完成会话/);
});

for (const [name, change] of [
 ['active', f=>{f.review.thread.active=true;}],
 ['active status', f=>{f.review.thread.status={type:'active'};}],
 ['unknown status', f=>{f.review.thread.status={type:'unknown'};}],
 ['missing status', f=>{delete f.review.thread.status;}],
]) {
 test(`complete rejects old completed turn with child ${name}`,async t=>{const f=fixture(t),cp=f.ready();change(f);await assert.rejects(f.complete(cp),/仍有子代理运行/);});
 test(`accept rejects old completed turn with child ${name}`,async t=>{const f=fixture(t),cp=f.ready(),r=await f.complete(cp);change(f);await assert.rejects(f.execution.accept(f.d,f.a,r.receiptId),/未结束的子代理/);});
}
test('notLoaded inactive child with completed turn can be adopted',async t=>{const f=fixture(t),cp=f.ready();f.review.thread.status={type:'notLoaded'};const r=await f.complete(cp);assert((await f.execution.accept(f.d,f.a,r.receiptId)).id);});
test('profiled native command is sealed by its source owner and inherited without replay or parent forgery',async t=>{
 const f=fixture(t),target=join(f.cwd,'syntax.mjs');writeFileSync(target,"import './missing.mjs'; export const value=1;\n");f.data.god_checks=[{id:'syntax',repoIndex:0,argv:[process.execPath,'--check',target],reuseProfile:'node-mjs-syntax/v1'}];f.save();f.a.runId='source-run';
 const sourceAgent=f.w.g.agents.get('codex');sourceAgent.id='codex';sourceAgent.available=true;sourceAgent.discoveryIdentity=()=>({kind:'connection',socketPath:'/native-evidence-fixture'});const {contextInstanceId}=await import('../src/agents/context-health.mjs'),instanceId=contextInstanceId('codex',sourceAgent.discoveryIdentity());
 let epoch=0;const sourceRun={id:'source-run',attemptId:f.a.id,sessionId:f.a.sessionId,turnId:f.a.turnId,executionEnded:true};
 f.w.g.store={continuityForSession:id=>({logical:{id:'logical',backend:'codex',currentEpoch:epoch},segment:{instanceId,state:'current',epoch:id==='parent'?0:epoch}}),continuitySegment:()=>({nativeSessionId:'parent'}),runRecord:id=>id==='source-run'?sourceRun:id==='new-run'?{...sourceRun,id:'new-run',attemptId:'successor',sessionId:'new-parent',turnId:'new-turn'}:null};
 const cp=f.ready(),checkpoint=f.w.db.get('artifact',cp.checkpointId);
 if(process.platform!=='darwin'||process.arch!=='arm64'||process.version!=='v26.8.2'){
  assert.equal(cp.requiredChecks[0].reuseUnavailable,'check_profile_unverified');assert.equal(cp.requiredChecks[0].inherited,undefined);assert.equal(checkpoint.syntaxProfiles,undefined);
  const result=await f.complete(cp),receipt=await f.execution.accept(f.d,f.a,result.receiptId);assert.equal(receipt.commands[0].itemId,'check');assert.equal(receipt.commands[0].inheritedEvidenceRef,undefined);
  await f.execution.sealContinuation({logicalId:'logical',sourceEpoch:0},f.a);assert.equal(f.w.artifacts(f.d.id).filter(row=>row.stage==='continuity-check').length,0,'an unqualified runtime cannot seal inheritable syntax evidence');
  const successor=f.w.db.create('attempt',{...f.a,id:'successor',sessionId:'new-parent',turnId:'new-turn',runId:'new-run'});f.d.activeAttemptId=successor.id;epoch=1;
  const next=f.execution.checkpoint(f.d.id,{attemptId:successor.id});assert.equal(next.requiredChecks[0].reuseUnavailable,'check_profile_unverified');assert.equal(next.requiredChecks[0].inherited,undefined);assert.deepEqual(next.requiredChecks[0].argv,f.data.god_checks[0].argv);
  f.items.splice(1,1);f.items[0].command=f.cmd('new-checkpoint',[...f.execution.controlCommand,'execution','checkpoint','--delivery',f.d.id,'--attempt',successor.id]).command;f.items[0].aggregatedOutput=JSON.stringify(next);f.parent.id='new-parent';f.parent.turns[0].id='new-turn';
  await assert.rejects(f.execution.complete(f.d.id,{attemptId:successor.id,checkpointId:next.checkpointId}),/检查 syntax 缺少/,'successor still requires a fresh successful native command receipt');
  t.diagnostic(`node-mjs-syntax/v1 unavailable on ${process.platform}/${process.arch}/${process.version}; ordinary receipt accepted, inheritance refused, fresh successor check required`);return;
 }
 const proof=checkpoint.syntaxProfiles.syntax;assert.ok(proof);f.items[1].command=proof.nativeCommand;f.items[1].aggregatedOutput=proof.marker;
 const sourceItems=structuredClone(f.items),sourceReview=structuredClone(f.review),agent=f.w.g.agents.get('codex'),originalReview=agent.executionReview;agent.executionReview=async(parent,child)=>{if(parent!=='parent')return originalReview(parent,child);const row=structuredClone(sourceReview);if(child!=='reviewer'){row.thread.id=child;row.turn.id='spec-turn';const report=JSON.parse(row.items.at(-1).text);report.axis='spec';row.items.at(-1).text='half report';}return row;};agent.executionItems=async id=>id==='parent'?sourceItems:f.items;
 await f.execution.sealContinuation({logicalId:'logical',sourceEpoch:0},f.a);const sealed=f.w.artifacts(f.d.id).find(x=>x.stage==='continuity-check');assert.equal(sealed.origin.itemId,'check');assert.equal(f.w.artifacts(f.d.id).filter(row=>row.stage==='continuity-review').length,1);
 const successor=f.w.db.create('attempt',{...f.a,id:'successor',sessionId:'new-parent',turnId:'new-turn',runId:'new-run'});f.d.activeAttemptId=successor.id;epoch=1;
 const next=f.execution.checkpoint(f.d.id,{attemptId:successor.id});assert.equal(next.requiredChecks[0].inherited,true);assert.deepEqual(next.requiredReviewAxes,['spec']);assert.equal(next.requiredChecks[0].command,undefined);
 f.items.splice(1,2);f.items[0].command=f.cmd('new-checkpoint',[...f.execution.controlCommand,'execution','checkpoint','--delivery',f.d.id,'--attempt',successor.id]).command;f.items[0].aggregatedOutput=JSON.stringify(next);f.review.thread.parentThreadId='new-parent';f.parent.id='new-parent';f.parent.turns[0].id='new-turn';
 const result=await f.execution.complete(f.d.id,{attemptId:successor.id,checkpointId:next.checkpointId}),receipt=await f.execution.accept(f.d,successor,result.receiptId);assert.equal(receipt.commands[0].inheritedEvidenceRef,sealed.id);assert.equal(receipt.commands[0].origin.sessionId,'parent');assert.ok(receipt.reviews.find(row=>row.axis==='standards').inheritedEvidenceRef);assert.equal(receipt.reviews.find(row=>row.axis==='standards').origin.sessionId,'parent');assert.equal(f.items.filter(x=>x.command===proof.nativeCommand).length,0);
 const original=sourceItems[1];sourceItems[1]={id:'check',type:'agentMessage',text:proof.marker};await assert.rejects(f.execution.accept(f.d,successor,result.receiptId),/原生来源/);sourceItems[1]=original;
 const oldReport=sourceReview.items[0].text;sourceReview.items[0].text='half review';await assert.rejects(f.execution.accept(f.d,successor,result.receiptId));sourceReview.items[0].text=oldReport;
 f.review.thread.parentThreadId='parent';await assert.rejects(f.execution.accept(f.d,successor,result.receiptId),/父会话|子代理/);f.review.thread.parentThreadId='new-parent';
 writeFileSync(target,'export const value=2;\n');await assert.rejects(f.execution.accept(f.d,successor,result.receiptId));
 writeFileSync(target,"import './missing.mjs'; export const value=1;\n");const beforeLater=agent.executionReview;agent.executionReview=async(parent,child)=>{if(child!=='later-standards')return beforeLater(parent,child);const row=structuredClone(f.review);row.thread.id=child;row.turn.id='later-review-turn';const report=JSON.parse(row.items[0].text);report.axis='standards';report.verdict='changes';report.findings=[{severity:'Important',text:'new complete finding'}];row.items[0].text=JSON.stringify(report);return row;};f.items.push({id:'later-spawn',type:'subAgentActivity',kind:'started',agentThreadId:'later-standards',startedAtMs:f.now+5});
 await f.execution.sealContinuation({id:'second-continuation',logicalId:'logical',sourceEpoch:1},successor);epoch=2;const third={...successor,sessionId:'third-parent'},nextCheckpoint=f.w.db.get('artifact',next.checkpointId);assert.equal(f.execution.inheritableReview(f.d,third,nextCheckpoint,'standards'),null,'a newer complete failure cannot fall back to an older pass');assert.ok(f.execution.inheritableReview(f.d,third,nextCheckpoint,'spec'));
});
