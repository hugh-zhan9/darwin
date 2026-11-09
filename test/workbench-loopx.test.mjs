import test, {mock} from 'node:test';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {validateWorkspaceTextFile} from '../src/workspace.mjs';
import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync, readFileSync, cpSync, rmSync} from 'node:fs';
import {join, basename} from 'node:path';
import {randomUUID} from 'node:crypto';
import {quote} from 'shell-quote';
import {stringify} from 'yaml';
import {workbenchFixture} from './fixtures/workbench.mjs';
import {hash} from '../packages/god-workflow/store.mjs';

async function running(t, {multi = false, modern = false, missingSkill = false, largeBase = false} = {}) {
  const f = workbenchFixture(t);
  for (const name of ['plan2exec', 'exec', 'code-review']) {
    if (missingSkill && name === 'exec') continue;
    mkdirSync(join(f.config.workbench.skillRoot, name));
    writeFileSync(join(f.config.workbench.skillRoot, name, 'SKILL.md'), `FULL ${name} SKILL\n${'x'.repeat(22000)}\nEND ${name} SKILL`);
  }
  f.agents[0].capabilities.loopxExec = true;
  f.agents[0].executionItems = async (session, turn) => f.threads.get(session).turns.find(item => item.id === turn)?.items ?? [];
  f.agents[0].executionReview = async () => {throw Error('unknown child');};
  if (largeBase) {writeFileSync(join(f.repo, 'generated.pb.go'), largeBase === 'binary' ? Buffer.alloc(1100000) : '// generated original\n' + 'x'.repeat(1100000)); f.git(['add', 'generated.pb.go']); f.git(['commit', '-qm', 'large fixture baseline']);}
  if (multi) {
    const second = join(f.dir, 'second'); cpSync(f.repo, second, {recursive: true}); f.config.projects.p = f.dir;
    const project = f.w.project('p'); f.w.saveProject('p', project.revision, {...project, repositories: [f.repo, second]});
  }
  let d = await f.start();
  if (modern) f.w.update(d.id, {workflowContractVersion: 2});
  while (!d.approvalReady) d = await f.finish(d.id);
  await f.w.decide(d.id, {expectedRevision: d.revision, approveImplementation: true, note: '批准现有设计并完成执行', requestKey: randomUUID()});
  await f.w.idle(); d = f.w.row(d.id);
  if (!missingSkill) assert.equal(d.state, 'running', d.error);
  return {...f, id: d.id};
}

async function receipt(f, mutate = () => {}) {
  let d = f.w.row(f.id); const a = f.w.db.get('attempt', d.activeAttemptId), agent = f.gateway.agents.get(a.backend);
  const checks = d.workspaces.map((ws, repoIndex) => {writeFileSync(join(ws.path, 'main.txt'), `implemented ${repoIndex}\n`); return {id: `check-${repoIndex}`, repoIndex, argv: [process.execPath, '-e', 'process.exit(0)']};});
  mutate(d);
  const plan = {schema: 'loopx-plan/v1', source: d.execution.sourcePath, status: 'ready', slices: [{id: 'P-001', status: 'done', depends: []}], god_checks: checks};
  if (d.workflowContractVersion === 2) {
    plan.god_acceptance = Object.fromEntries(d.workspaces.map((ws, i) => {
      writeFileSync(join(ws.path, 'runner.mjs'), '// approved runner');
      writeFileSync(join(ws.path, 'targets.json'), JSON.stringify({environment: 'test', targets: [{host: 'host', tenant: 'tenant', environment: 'test', job: 'service', serviceId: 'id', endpoint: 'https://test.example'}]}));
      return [i, {reason: '验证批准的业务场景', commands: [{runner: 'runner.mjs', interpreter: 'node', args: ['--approved'], environmentFile: 'targets.json', scenarios: [{id: 'happy', requirement: '明确任务', expected: {state: 'done'}}]}]}];
    }));
  }
  const save = () => writeFileSync(d.execution.planPath, `---\n${stringify(plan)}---\n## P-001 Implement\n\n实现批准需求，保持原有行为。\n\n> writes: main.txt\n> anchors: approved requirement\n> architecture: existing owner\n> verify: declared commands\n`);
  save(); const cp = f.w.execution.checkpoint(f.id, {attemptId: a.id}), now = Date.now() + 10;
  const command = (id, argv, cwd, output, offset) => ({type: 'commandExecution', id, command: quote(['/bin/zsh', '-lc', quote(argv)]), cwd, status: 'completed', exitCode: 0, aggregatedOutput: output, startedAtMs: now + offset, completedAtMs: now + offset + 1});
  const items = [command('checkpoint-native', [...d.execution.controlCommand, 'execution', 'checkpoint', '--delivery', f.id, '--attempt', a.id], d.workspaces[0].path, JSON.stringify(cp), 0), ...checks.map((check, i) => command('check-' + i, check.argv, d.workspaces[i].path, 'native passing output ' + i, 2 + i * 2)), ...['standards', 'spec'].map((axis, i) => ({type: 'subAgentActivity', kind: 'started', agentThreadId: axis, startedAtMs: now + 20 + i * 2}))];
  agent.executionItems = async () => items;
  agent.executionReview = async (parent, child) => ({thread: {id: child, parentThreadId: parent, status: {type: 'idle'}, cwd: d.workspaces[0].path, createdAtMs: now + 20}, firstTurn: {id: child + '-turn', startedAtMs: now + 20}, turn: {id: child + '-turn', status: 'completed', startedAtMs: now + 20}, items: [{type: 'agentMessage', text: JSON.stringify({kind: 'god-review', axis: child, verdict: 'pass', findings: [], codeSnapshots: cp.codeSnapshots, acceptancePlanDigest: cp.acceptancePlanDigest})}]});
  plan.status = 'complete'; save();
  const completed = await f.w.execution.complete(f.id, {attemptId: a.id, checkpointId: cp.checkpointId});
  return {a, cp, plan, save, items, ...completed};
}

test('exec profile includes full installed skills, exact commands, adopted sources and protected baselines', async t => {
  const f = await running(t, {modern: true}), d = f.w.row(f.id), a = f.w.db.get('attempt', d.activeAttemptId);
  assert.equal(a.executionKind, 'loopx'); assert.equal(a.materialDigest, d.materialDigest ?? null);
  const prompt = f.calls.filter(c => c.method === 'start').at(-1).input[0].text;
  for (const skill of ['plan2exec', 'exec', 'code-review']) assert(prompt.includes(`END ${skill} SKILL`));
  for (const value of [a.id, d.execution.sourcePath, d.execution.planPath, d.workspaces[0].baselineFile, d.execution.baselines[0].baselineFile]) assert(prompt.includes(value));
  assert.match(prompt, /max_workers=1/); assert.match(prompt, /god_acceptance/); assert.match(prompt, /god-e2e\/v1/); assert.match(prompt, /不清理/); assert.match(prompt, /Critical\/Important/); assert.match(prompt, /真实调用宿主子代理/); assert.match(prompt, /不能 commit/);
  assert.equal(d.execution.controlCommand[0], process.execPath); assert.equal(basename(d.execution.controlCommand[1]), 'god.mjs');
  assert(prompt.includes(quote([...d.execution.controlCommand, 'execution', 'checkpoint', '--delivery', f.id, '--attempt', a.id])));
  assert.doesNotMatch(prompt, /commandExecution 工具/);
  const call = JSON.parse(prompt.match(/^exec_command 参数=(.+)$/m)[1]);
  assert.equal(call.cmd, quote([...d.execution.controlCommand, 'execution', 'checkpoint', '--delivery', f.id, '--attempt', a.id]));
  assert.equal(call.workdir, d.workspaces[0].path);
  assert.equal(call.argv, undefined);
  assert.match(prompt, /commandExecution 是宿主保存的执行记录类型/);
  assert.match(prompt, /工具自动使用 shell 启动是受支持的/);
});

test('all repositories settle once from real receipt without a second host check or review run', async t => {
  const f = await running(t, {multi: true}); const d = f.w.row(f.id);
  assert.equal(d.workspaces.length, 2); assert(d.workspaces.every(ws => ws.baselineFile));
  f.w.command = async () => assert.fail('duplicate host check'); f.w.reviews.start = async () => assert.fail('duplicate host review');
  const r = await receipt(f); assert.equal(f.w.row(f.id).stage, 'develop'); assert.equal(f.w.view(f.id).stage, 'verify'); assert.equal(f.w.view(f.id).phaseLabel, '代码审查'); assert.equal(f.w.view(f.id).sessions.at(-1).stage, 'develop');
  const result = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}});
  assert.equal(result.stage, 'release'); assert.equal(result.state, 'verified');
  assert.equal(f.w.db.all('attempt').filter(a => a.stage === 'develop').length, 1); assert.equal(f.w.db.all('attempt').filter(a => a.stage === 'verify').length, 0);
  assert.equal(result.artifacts.filter(a => a.stage === 'verify' && a.valid).length, 2); assert.equal(result.artifacts.filter(a => a.stage === 'review-axis' && a.valid).length, 4);
  assert.equal(result.artifacts.filter(a => a.stage === 'changes' && a.valid).length, 2);
  assert.deepEqual(result.verificationSet, r.cp.codeSnapshots); assert.equal(result.checkEvidence[1][0].stdout, 'native passing output 1'); assert.equal(result.checkEvidence[1][0].executionReceiptId, r.receiptId);
  f.w.releases.assertCode(f.w.row(f.id));
});

test('v2 uses checkpoint acceptance instead of final JSON and retains post-deploy business validation', async t => {
  const f = await running(t, {modern: true}), r = await receipt(f);
  const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId, acceptance: {reason: 'forged', commands: []}}});
  assert.equal(d.state, 'verified'); assert.equal(d.acceptancePlans[0].commands[0].args[0], '--approved'); assert.equal(d.acceptancePlans[0].commands[0].scenarios[0].expected.state, 'done');
  assert.equal(d.artifacts.find(a => a.stage === 'verify').acceptancePlanDigest, hash(d.acceptancePlans));
  assert.equal(f.w.acceptance.applies(d, {steps: [{target: {environment: 'test'}}]}), true); assert.throws(() => f.w.acceptance.assertCompleted(d));
  f.w.releases.assertCode(f.w.row(f.id));
});

test('missing receipt blocks without a false business question or verification', async t => {const f = await running(t); const d = await f.finish(f.id); assert.equal(d.state, 'blocked'); assert.match(d.error, /完整回执/); assert.equal(d.questions.length, 0); assert.equal(d.artifacts.some(a => a.stage === 'verify' && a.valid), false); assert.equal(d.availableActions[0].id, 'continue');});
for (const verdict of ['changes', 'blocked']) test(`unfinished exec ${verdict} without questions does not request a user decision`, async t => {const f = await running(t), before = f.calls.length; const d = await f.finish(f.id, {verdict, summary: '实际检查尚未完成'}); assert.equal(d.state, verdict === 'changes' ? 'paused' : 'blocked'); assert.match(d.error, /执行未完成/); assert.equal(d.availableActions[0].id, 'continue'); assert.equal(f.calls.length, before);});
test('real business questions remain actionable', async t => {const f = await running(t); const d = await f.finish(f.id, {verdict: 'blocked', questions: [{id: 'scope', text: '具体业务分歧', options: ['A', 'B']}]}); assert.equal(d.state, 'needs_decision'); assert.equal(d.availableActions[0].id, 'decide');});

test('pause preserves completed receipt and continue restores release without launching an analyzer', async t => {
  const f = await running(t), r = await receipt(f); await f.w.pause(f.id, f.w.row(f.id).revision); let d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}});
  assert.equal(d.stage, 'release'); assert.equal(d.state, 'paused'); assert.throws(() => f.w.releases.assertCode(f.w.row(f.id)));
  const starts = f.calls.filter(c => c.method === 'start').length; d = await f.w.continue(f.id, d.revision); await f.w.idle();
  assert.equal(d.state, 'verified'); assert.equal(f.calls.filter(c => c.method === 'start').length, starts);
});
test('paused release cannot continue after code changes', async t => {const f = await running(t), r = await receipt(f); await f.w.pause(f.id, f.w.row(f.id).revision); const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); writeFileSync(join(d.workspaces[0].path, 'main.txt'), 'later'); await assert.rejects(f.w.continue(f.id, d.revision), /代码/); assert.equal(f.w.row(f.id).state, 'paused');});
test('source changes retain adopted execution evidence but cannot authorize release', async t => {const f = await running(t), r = await receipt(f); f.w.update(f.id, {sourceChanged: true, autoRelease: {enabled: true}}); let releases = 0; f.w.autoRelease.run = async () => {releases++;}; const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.acceptedReceiptId, r.receiptId); assert.equal(d.sourceChanged, true); assert.throws(() => f.w.releases.assertCode(f.w.row(f.id))); assert.equal(releases, 0);});
test('changed code after receipt cannot settle execution', async t => {const f = await running(t), r = await receipt(f); writeFileSync(join(f.w.row(f.id).workspaces[0].path, 'main.txt'), 'changed after review'); const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.state, 'blocked'); assert.equal(d.artifacts.some(a => a.stage === 'verify' && a.valid), false);});
test('receipt projection remains atomic when storing an artifact fails', async t => {const f = await running(t), r = await receipt(f), create = f.w.db.create.bind(f.w.db); f.w.db.create = (kind, data) => {if (data.stage === 'verify') throw Error('storage failed'); return create(kind, data);}; const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.state, 'blocked'); assert.equal(d.artifacts.some(a => ['changes', 'verify', 'review-axis'].includes(a.stage) && a.valid), false); assert.equal(d.acceptedReceiptId, undefined);});

test('recovery migrates only empty develop decisions and preserves genuine design approval', async t => {
  const f = workbenchFixture(t); let d = await f.start(); d = await f.finish(d.id); d = await f.finish(d.id); f.w.recover(); assert.equal(f.w.row(d.id).state, 'needs_decision');
  f.w.update(d.id, {stage: 'develop', approvalReady: false, questions: [], state: 'needs_decision'}); f.w.recover(); assert.equal(f.w.row(d.id).state, 'paused'); assert.equal(f.w.view(d.id).availableActions[0].id, 'continue');
  f.w.update(d.id, {questions: [{id: 'business'}], state: 'needs_decision'}); f.w.recover(); assert.equal(f.w.row(d.id).state, 'needs_decision');
});
test('missing full exec skill blocks explicitly without falling back to legacy implementation', async t => {const f = await running(t, {missingSkill: true}), d = f.w.row(f.id); assert.equal(d.state, 'blocked'); assert.match(d.error, /exec skill/); assert.equal(f.calls.filter(c => c.method === 'start').length, 2);});

test('legacy writeback uses completed original exec run and cannot borrow an unrelated verify run', async t => {
  const f = await running(t), r = await receipt(f); await f.finish(f.id, {extra: {executionReceipt: r.receiptId}});
  f.w.update(f.id, {state: 'completed'}); f.gateway.workitems.configure([{...f.source, enabled: true}]); f.provider.availableActions = async () => ['comment']; f.provider.performAction = async () => assert.fail('not authorized'); f.provider.reconcileAction = async () => ({state: 'unknown'});
  const context = await f.w.writebackContext(f.id); assert.equal(context.runId, r.a.runId); assert.equal(f.w.db.get('attempt', r.a.id).stage, 'develop');
  assert.equal(f.w.db.all('attempt').filter(a => a.stage === 'verify').length, 0);
  f.w.db.create('attempt', {deliveryId: f.id, stage: 'verify', snapshotId: f.w.row(f.id).snapshotId, state: 'completed', runId: 'unrelated'});
  assert.equal((await f.w.writebackContext(f.id)).runId, r.a.runId);
  f.w.update(f.id, {acceptedReceiptId: 'unknown'}); await assert.rejects(f.w.writebackContext(f.id), /验证运行/);
});
test('v2 writeback still requires its true post-deploy acceptance run', async t => {
  const f = await running(t, {modern: true}), r = await receipt(f); await f.finish(f.id, {extra: {executionReceipt: r.receiptId}});
  f.w.update(f.id, {state: 'completed'}); f.gateway.workitems.configure([{...f.source, enabled: true}]); f.provider.availableActions = async () => ['comment']; f.provider.performAction = async () => assert.fail('not authorized'); f.provider.reconcileAction = async () => ({state: 'unknown'});
  await assert.rejects(f.w.writebackContext(f.id), /业务验收证据/);
});
test('legacy unfinished task resumes existing edits with no implicit contract upgrade or external authorization', async t => {
  const f = await running(t); const d = await f.finish(f.id, {verdict: 'changes'}), ws = d.workspaces[0]; writeFileSync(join(ws.path, 'main.txt'), 'previous user implementation');
  f.w.update(f.id, {workflowContractVersion: undefined, execution: null, state: 'needs_decision', questions: [], approvalReady: false, autoRelease: {enabled: false, status: 'off'}}); f.w.recover();
  const resumed = f.w.row(f.id); await f.w.continue(f.id, resumed.revision); await f.w.idle(); const current = f.w.row(f.id);
  assert.equal(current.state, 'running'); assert.equal(current.workflowContractVersion, undefined); assert.equal(current.autoRelease.enabled, false); assert.equal(readFileSync(join(ws.path, 'main.txt'), 'utf8'), 'previous user implementation');
  assert.equal(current.workspaces[0].baselineHash, ws.baselineHash); assert.equal(current.execution.kind, 'loopx');
});
test('current delivery execution metadata cannot relabel an older legacy attempt', async t => {
  const f = workbenchFixture(t); let d = await f.start(); d = await f.finish(d.id); d = await f.finish(d.id); await f.w.decide(d.id, {expectedRevision: d.revision, approveImplementation: true, note: '批准', requestKey: randomUUID()}); await f.w.idle();
  const a = f.w.db.get('attempt', f.w.row(d.id).activeAttemptId); assert.equal(a.executionKind, undefined); f.w.update(d.id, {execution: {kind: 'loopx', phase: 'verify'}});
  assert.equal(f.w.view(d.id).stage, 'develop'); d = await f.finish(d.id); assert.equal(d.stage, 'verify'); assert.equal(d.state, 'running'); assert.equal(f.w.db.get('attempt', d.activeAttemptId).backend, 'claude');
});
test('source adoption invalidates active execution metadata without deleting historical material', async t => {
  const f = await running(t); const original = f.w.row(f.id).execution; await f.finish(f.id, {verdict: 'changes'}); const changed = f.fact(); changed.body = 'new approved requirement'; f.setFact(changed);
  let d = await f.w.refreshSource(f.id); f.w.schedule = async () => {}; f.w.adopt(f.id, d.revision, d.newSnapshotId); await f.w.idle(); d = f.w.row(f.id);
  assert.equal(d.execution, null); assert.equal(d.acceptedReceiptId, null); assert(readFileSync(original.sourcePath, 'utf8').includes('明确任务'));
});
test('rereading documents invalidates execution metadata but preserves historical material', async t => {
  const f = await running(t); const original = f.w.row(f.id).execution; const d = await f.finish(f.id, {verdict: 'changes'}); f.w.schedule = async () => {};
  await f.w.retryDocuments(f.id, d.revision); await f.w.idle(); assert.equal(f.w.row(f.id).execution, null); assert.equal(f.w.row(f.id).acceptedReceiptId, null); assert(readFileSync(original.sourcePath, 'utf8'));
});
test('closed workflow records completed evidence but cannot start external publication', async t => {
  const f = await running(t), r = await receipt(f); f.w.update(f.id, {autoRelease: {enabled: true}}); let publications = 0; f.w.autoRelease.run = async () => {publications++;}; f.w.closed = true;
  const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.state, 'paused'); assert.equal(d.stage, 'release'); assert.equal(d.acceptedReceiptId, r.receiptId); assert.equal(publications, 0);
});

test('exec large generated-file change keeps full native review and marks display as incomplete', async t => {const f = await running(t, {largeBase: true}), r = await receipt(f, d => writeFileSync(join(d.workspaces[0].path, 'generated.pb.go'), '// generated changed\n' + 'y'.repeat(1100000))); const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.state, 'verified'); const changes = JSON.parse(d.artifacts.find(a => a.stage === 'changes').text); assert.equal(changes.fullDiffIncluded, false); assert.equal(changes.displayOnly, true); const file = changes.changes.find(file => file.path === 'generated.pb.go'); assert(file.before.hash); assert(file.after.hash); assert.notEqual(file.before.hash, file.after.hash); assert.equal(file.after.text, undefined); assert.match(changes.reason, /单文件/);});
test('exec large aggregate display diff is explicitly omitted without losing its verified identity', async t => {const f = await running(t), r = await receipt(f, d => {for (const name of ['a.txt', 'b.txt']) writeFileSync(join(d.workspaces[0].path, name), name.repeat(150000));}); const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.state, 'verified'); const changes = JSON.parse(d.artifacts.find(a => a.stage === 'changes').text); assert.equal(changes.fullDiffIncluded, false); assert.match(changes.reason, /完整文本差异/); assert.equal(changes.snapshotId, r.cp.codeSnapshots[0]);});
test('missing original baseline is still rejected after native review', async t => {const f = await running(t), r = await receipt(f); rmSync(f.w.row(f.id).workspaces[0].baselineFile); const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.state, 'blocked'); assert.equal(d.artifacts.some(a => a.stage === 'verify' && a.valid), false);});
test('verification document presents both full independent reports', async t => {const f = await running(t), r = await receipt(f); const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}), text = d.artifacts.find(a => a.stage === 'verify').text; assert.match(text, /Standards · 代码规范/); assert.match(text, /Spec · 需求符合度/); assert.equal((text.match(/"kind": "god-review"/g) ?? []).length, 2); assert.match(text, /"findings": \[\]/);});

test('exec native review does not require an unused second backend to be online', async t => {const f = workbenchFixture(t); f.agents[0].capabilities.loopxExec = true; f.agents[1].available = false; const d = await f.start(); assert.equal(d.state, 'running'); assert.equal(f.calls.filter(c => c.method === 'start').length, 1);});
test('altered original baseline is rejected instead of becoming display-only evidence', async t => {const f = await running(t), r = await receipt(f); const baselineFile = f.w.row(f.id).workspaces[0].baselineFile, baseline = JSON.parse(readFileSync(baselineFile, 'utf8')); baseline.files[0].text = 'forged original text'; writeFileSync(baselineFile, JSON.stringify(baseline)); const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.state, 'blocked'); assert.match(d.error, /原始代码快照变化/); assert.equal(d.artifacts.some(a => a.stage === 'verify' && a.valid), false);});
test('unknown binary changes cannot be hidden by the display budget exception', async t => {const f = await running(t), r = await receipt(f, d => writeFileSync(join(d.workspaces[0].path, 'binary.data'), Buffer.from([0, 1, 2]))); const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.state, 'blocked'); assert.equal(d.artifacts.some(a => a.stage === 'verify' && a.valid), false);});
test('workflow settlement cannot skip the terminal parent evidence gate', async t => {const f = await running(t), r = await receipt(f), agent = f.gateway.agents.get(r.a.backend); agent.read = async () => ({...f.threads.get(r.a.sessionId), status: {type: 'active'}}); const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.state, 'unknown'); assert.equal(d.artifacts.some(a => a.stage === 'verify' && a.valid), false);});

for (const name of ['.env', 'payload.png']) test(`large ${name} remains rejected despite hash-only snapshot`, async t => {const f = await running(t), r = await receipt(f, d => writeFileSync(join(d.workspaces[0].path, name), name === '.env' ? 'SECRET=value\n'.repeat(100000) : Buffer.alloc(1100000))); const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.state, 'blocked'); assert.equal(d.artifacts.some(a => a.stage === 'verify' && a.valid), false);});
test('deleted large tracked text is validated against its original Git object', async t => {const f = await running(t, {largeBase: true}), r = await receipt(f, d => rmSync(join(d.workspaces[0].path, 'generated.pb.go'))); const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.state, 'verified'); const changes = JSON.parse(d.artifacts.find(a => a.stage === 'changes').text); assert.equal(changes.fullDiffIncluded, false); assert.equal(changes.changes.find(file => file.path === 'generated.pb.go').after.kind, 'missing');});
test('missing original large Git object cannot use display-only evidence', async t => {const f = await running(t, {largeBase: true}), r = await receipt(f, d => writeFileSync(join(d.workspaces[0].path, 'generated.pb.go'), 'updated\n'.repeat(150000))); const blob = f.git(['rev-parse', 'HEAD:generated.pb.go']); rmSync(join(f.repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2))); const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.state, 'blocked'); assert.equal(d.artifacts.some(a => a.stage === 'verify' && a.valid), false);});

for (const status of ['completed', 'interrupted', 'failed']) test(`parent ${status} retains ownership while a leaf remains active`, async t => {
  const f = await running(t), a = f.w.db.get('attempt', f.w.row(f.id).activeAttemptId), agent = f.gateway.agents.get(a.backend), ticket = f.w.row(f.id).projectTicket; let leafStatus = 'inProgress';
  agent.executionItems = async () => [{type: 'subAgentActivity', kind: 'started', agentThreadId: 'writer'}];
  agent.executionReview = async (parent, id) => ({thread: {id, parentThreadId: parent, status: {type: 'idle'}}, turn: {id: 'leaf-turn', status: leafStatus}, items: []});
  let d = await f.finish(f.id, {status, verdict: 'changes'}); assert.equal(d.state, 'unknown'); assert.equal(d.activeAttemptId, a.id); assert.equal(d.projectTicket, ticket); assert.equal(f.store.runRecord(a.runId).executionEnded, false); assert(f.gateway.runs.slots.has(a.runId)); await assert.rejects(f.w.continue(f.id, d.revision));
  const starts = f.calls.filter(c => c.method === 'start').length; await f.w.inspect(f.id); assert.equal(f.w.row(f.id).state, 'unknown'); leafStatus = 'completed'; await f.w.inspect(f.id); d = f.w.row(f.id);
  assert.equal(d.state, status === 'failed' ? 'blocked' : 'paused'); assert.equal(d.activeAttemptId, null); assert.equal(f.store.runRecord(a.runId).executionEnded, true); assert(!f.gateway.runs.slots.has(a.runId)); assert.equal(f.calls.filter(c => c.method === 'start').length, starts);
});
test('unreadable child evidence keeps original attempt inspectable', async t => {const f = await running(t), a = f.w.db.get('attempt', f.w.row(f.id).activeAttemptId), agent = f.gateway.agents.get(a.backend); agent.executionItems = async () => [{type: 'subAgentActivity', kind: 'started', agentThreadId: 'unknown'}]; agent.executionReview = async () => {throw Error('temporary read failure');}; const d = await f.finish(f.id, {verdict: 'blocked'}); assert.equal(d.state, 'unknown'); assert.equal(d.availableActions[0].id, 'inspect'); assert.equal(f.w.db.get('attempt', a.id).active, true);});
test('an unexpected active grandchild also prevents releasing execution ownership', async t => {const f = await running(t), a = f.w.db.get('attempt', f.w.row(f.id).activeAttemptId), agent = f.gateway.agents.get(a.backend); agent.executionItems = async () => [{type: 'subAgentActivity', kind: 'started', agentThreadId: 'writer'}]; agent.executionReview = async (parent, id) => ({thread: {id, parentThreadId: parent, status: {type: 'idle'}}, turn: {id: id + '-turn', status: id === 'writer' ? 'completed' : 'inProgress'}, items: id === 'writer' ? [{type: 'subAgentActivity', kind: 'started', agentThreadId: 'grandchild'}] : []}); const d = await f.finish(f.id, {verdict: 'changes'}); assert.equal(d.state, 'unknown'); assert.equal(d.activeAttemptId, a.id);});
test('launch failure cannot release an attempt with uncertain native children', async t => {const f = await running(t), a = f.w.db.get('attempt', f.w.row(f.id).activeAttemptId), agent = f.gateway.agents.get(a.backend), thread = f.threads.get(a.sessionId); thread.status.type = 'idle'; thread.turns[0].status = 'failed'; agent.executionItems = async () => [{type: 'subAgentActivity', kind: 'started', agentThreadId: 'writer'}]; agent.executionReview = async (parent, id) => ({thread: {id, parentThreadId: parent, status: {type: 'idle'}}, turn: {id: 'leaf-turn', status: 'inProgress'}, items: []}); await f.w.failAttempt(a.id, Error('transport failed')); assert.equal(f.w.row(f.id).state, 'unknown'); assert.equal(f.w.db.get('attempt', a.id).active, true); assert(f.gateway.runs.slots.has(a.runId));});

test('deleted large binary baseline is rejected after reading its original Git object', async t => {const f = await running(t, {largeBase: 'binary'}), r = await receipt(f, d => rmSync(join(d.workspaces[0].path, 'generated.pb.go'))); const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.state, 'blocked'); assert.equal(d.artifacts.some(a => a.stage === 'verify' && a.valid), false);});
test('closure reads descendant ancestry and ignores messages back to the parent', async t => {const f = await running(t), a = f.w.db.get('attempt', f.w.row(f.id).activeAttemptId), agent = f.gateway.agents.get(a.backend), reads = []; agent.executionItems = async () => [{type: 'subAgentActivity', kind: 'started', agentThreadId: 'writer'}]; agent.executionReview = async (root, id, ancestors) => {reads.push({root, id, ancestors}); return {thread: {id, parentThreadId: ancestors.at(-1) ?? root, status: {type: 'idle'}}, turn: {id: id + '-turn', status: 'completed'}, items: id === 'writer' ? [{type: 'subAgentActivity', kind: 'interacted', agentThreadId: root}, {type: 'subAgentActivity', kind: 'started', agentThreadId: 'grandchild'}] : []};}; const d = await f.finish(f.id, {verdict: 'changes'}); assert.equal(d.state, 'paused'); assert(reads.some(read => read.root === a.sessionId && read.id === 'grandchild' && read.ancestors[0] === 'writer'));});

test('concurrent duplicate completion events adopt one receipt without downgrading the delivery', async t => {
  const f = await running(t), r = await receipt(f), agent = f.gateway.agents.get(r.a.backend), read = agent.read;
  let release, entered; const gate = new Promise(resolve => {release = resolve;}); const started = new Promise(resolve => {entered = resolve;}); let firstRead = true;
  agent.read = async (...args) => {if (firstRead) {firstRead = false; entered(); await gate;} return read(...args);};
  const first = f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); await started;
  const second = agent.eventHandler({type: 'completed', sessionId: r.a.sessionId, runId: r.a.turnId, status: 'completed'}); release(); await Promise.all([first, second]); await f.w.idle();
  const d = f.w.row(f.id); assert.equal(d.state, 'verified'); assert.equal(d.acceptedReceiptId, r.receiptId); assert.equal(f.w.artifacts(f.id).filter(a => a.stage === 'verify').length, 1); assert.equal(f.w.artifacts(f.id).filter(a => a.stage === 'develop' && !a.valid).length, 0);
});

test('invalidated native receipt cannot settle even when current code is unchanged', async t => {const f = await running(t), r = await receipt(f), proof = f.w.db.get('artifact', r.receiptId); f.w.db.update('artifact', proof.id, proof.revision, {valid: false}); const d = await f.finish(f.id, {extra: {executionReceipt: r.receiptId}}); assert.equal(d.state, 'blocked'); assert.equal(d.artifacts.some(a => a.stage === 'verify' && a.valid), false);});

for (const state of ['active', 'unknown']) test(`child thread ${state} with stale completed turn retains ownership`, async t => {const f = await running(t), a = f.w.db.get('attempt', f.w.row(f.id).activeAttemptId), agent = f.gateway.agents.get(a.backend); agent.executionItems = async () => [{type: 'subAgentActivity', kind: 'started', agentThreadId: 'writer'}]; agent.executionReview = async (parent, id) => ({thread: {id, parentThreadId: parent, status: {type: state}}, turn: {id: 'old-turn', status: 'completed'}, items: []}); const d = await f.finish(f.id, {verdict: 'changes'}); assert.equal(d.state, 'unknown'); assert.equal(d.activeAttemptId, a.id); assert(f.gateway.runs.slots.has(a.runId));});
test('growing complete-text input stops at the byte budget with bounded reads', t => {
  const f = workbenchFixture(t), path = join(f.dir, 'growing.txt'), chunk = Buffer.alloc(65536, 97); writeFileSync(path, chunk); const read = fs.readSync; let total = 0;
  const mocked = mock.method(fs, 'readSync', (...args) => {const count = read(...args); if (count) {total += count; fs.appendFileSync(path, chunk);} return count;}); syncBuiltinESMExports();
  try {assert.throws(() => validateWorkspaceTextFile(path, hash(chunk.toString())), /32 MiB 读取预算/); assert(total <= 32 * 1024 * 1024 + 65536);} finally {mocked.mock.restore(); syncBuiltinESMExports();}
});
test('complete-text validation rejects replacement inode even with identical bytes', t => {
  const f = workbenchFixture(t), path = join(f.dir, 'replace.txt'), text = 'same approved content'; writeFileSync(path, text); const read = fs.readSync; let replaced = false;
  const mocked = mock.method(fs, 'readSync', (...args) => {const count = read(...args); if (count && !replaced) {replaced = true; fs.renameSync(path, path + '.old'); writeFileSync(path, text);} return count;}); syncBuiltinESMExports();
  try {assert.throws(() => validateWorkspaceTextFile(path, hash(text)), /文件或路径已变化/); assert(replaced);} finally {mocked.mock.restore(); syncBuiltinESMExports();}
});
