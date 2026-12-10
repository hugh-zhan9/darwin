import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bugWatchOverview, bugWatchRunDetail } from '../packages/god-core/automation-api.mjs';
import { git } from '../packages/god-core/workspaces.mjs';
import { BranchMerge } from '../packages/god-integrations/branch-merge.mjs';
import { defaultKnowledgeRoot } from '../packages/god-integrations/knowledge-base.mjs';
import { remoteIdentity } from '../packages/god-integrations/test-merge.mjs';
import { BugWatchService, parseJsonBlock, validateBugWatchConfig } from '../packages/god-workflow/bug-watch.mjs';
import { Store } from '../src/store.mjs';

const targetBranch = 'dev-trs-zyk';
const localCheck = [process.execPath, '-e', `
  const value = require('node:fs').readFileSync('value.txt', 'utf8');
  if (value !== 'fixed\\n') { console.error('E2E: value is not fixed'); process.exitCode = 1; }
`];
const bug = { id: '101', title: 'Incorrect value', description: 'Expected fixed', url: 'https://project.feishu.cn/bug/101', contentDigest: 'digest-1' };
const analysis = { rootCause: 'Wrong initial value', confidence: 'high', affectedFiles: ['value.txt'], fixPlan: ['Correct the value'],
  symptoms: 'Wrong value', prevention: 'Check the expected value', verificationNotes: 'Run E2E' };
const fixedAnalysis = { ...analysis, alreadyFixed: true, alreadyFixedEvidence: 'repo-0/value.txt uses the corrected value in abc123.' };
const referenceDoc = { status: 'read', title: 'Requirement', markdown: 'The expected value is fixed.', digest: 'doc-digest' };

function fixture(t, { count = 1, agent, deployer, targets = {}, conflict = false, bugs = [bug], maxConcurrentRuns } = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'darwin-bug-watch-'));
  const project = join(dir, 'project');
  mkdirSync(project);
  const repos = Array.from({ length: count }, (_, index) => {
    const name = `repo-${index}`, root = join(project, name), remote = join(dir, `${name}.git`);
    git(dir, ['init', '--bare', '-b', 'base', remote]);
    git(dir, ['init', '-b', 'base', root]);
    git(root, ['config', 'user.name', 'BugWatch Test']);
    git(root, ['config', 'user.email', 'bugwatch@example.test']);
    writeFileSync(join(root, 'value.txt'), 'broken\n');
    git(root, ['add', '.']);
    git(root, ['commit', '-m', 'base']);
    git(root, ['remote', 'add', 'origin', remote]);
    git(root, ['push', 'origin', 'base', `base:${targetBranch}`]);
    if (conflict) {
      git(root, ['checkout', '-b', targetBranch]);
      writeFileSync(join(root, 'value.txt'), 'target-only\n');
      git(root, ['commit', '-am', 'change target']);
      git(root, ['push', 'origin', targetBranch]);
      git(root, ['checkout', 'base']);
    }
    return { name, root, remote, targetHead: git(remote, ['rev-parse', targetBranch]) };
  });
  const config = { stateDir: join(dir, 'state'), projects: { p: project }, ownerOpenId: 'ou_owner' };
  const store = new Store(config.stateDir, config);
  const notices = [], events = [], agentCalls = [], memoryCalls = [], previews = [], writebacks = [], closeCalls = [], errors = [];
  let pollCount = 0;
  const monitor = {
    async poll() { pollCount++; return { bugs, referenceDocs: [referenceDoc], materialDigest: 'material-1' }; },
    close() {},
    async previewWriteback(watch, id, { comment, targetState }) {
      const preview = { workItemId: id, comment, targetState, transitionId: '42', availableTransitions: [{ id: '42' }] };
      previews.push(preview);
      return preview;
    },
    async executeWriteback(watch, id, preview) {
      writebacks.push({ watchId: watch.id, id, preview });
      return { comment: { success: true } };
    },
    async closeResolvedBug(watch, id, { comment, targetState }) {
      closeCalls.push({ watchId: watch.id, id, comment, targetState });
      return { workItemId: id, commentAdded: Boolean(comment), steps: [{ transitionId: '42', stateKey: 'closed', stateName: '已关闭' }],
        finalState: 'closed', finalStateName: '已关闭' };
    },
  };
  const memory = {
    async recall(input) { memoryCalls.push({ kind: 'recall', ...input }); return [{ text: 'Previous fix evidence' }]; },
    async retain(input) { memoryCalls.push({ ...input, kind: 'retain' }); },
  };
  const gateway = {
    store, config, workflow: { memory },
    async notice(target, body, title, template) { notices.push({ target, body, title, template }); },
  };
  const service = new BugWatchService({
    gateway, monitor, deployer, maxConcurrentRuns, log: line => errors.push(line),
    async runAgent(input) {
      agentCalls.push(input);
      if (agent) return agent(input, agentCalls);
      if (input.mode === 'inspect') return '\`\`\`json\n' + JSON.stringify(analysis) + '\n\`\`\`';
      writeFileSync(join(input.cwd, 'value.txt'), 'fixed\n');
    },
  });
  service.on('changed', event => events.push(event));
  t.after(async () => {
    service.close();
    await service.idle();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const input = { name: 'Payments Bugs', projectId: 'p', repositories: repos.map(repo => repo.name),
    meegle: { space: 'space', bugType: 'bug' }, git: { baseBranch: 'base', targetBranch },
    e2e: { local: { command: localCheck } }, ...targets };
  return { dir, repos, config, store, service, input, monitor, gateway, notices, events, agentCalls, memoryCalls,
    previews, writebacks, closeCalls, errors, get pollCount() { return pollCount; } };
}

async function runWatch(f, input = f.input) {
  const watch = f.service.saveWatch(input);
  const poll = await f.service.pollWatch(watch.id);
  assert.equal(poll.createdRunIds.length, 1);
  await f.service.idle();
  return { watch, poll, run: f.service.getRun(poll.createdRunIds[0]) };
}

function assertLanded(repo) {
  assert.equal(git(repo.remote, ['show', `${targetBranch}:value.txt`]), 'fixed');
  assert.notEqual(git(repo.remote, ['rev-parse', targetBranch]), repo.targetHead);
  assert.equal(readFileSync(join(repo.root, 'value.txt'), 'utf8'), 'broken\n');
}

function assertKnowledge(f, watch, run) {
  const root = defaultKnowledgeRoot(f.config.stateDir, watch.projectId, watch.slug);
  assert.match(readFileSync(join(root, 'requirements', 'Requirement.md'), 'utf8'), /expected value is fixed/);
  assert.match(readFileSync(join(root, 'bugs', 'BUG-101.md'), 'utf8'), /Wrong initial value/);
  assert.match(readFileSync(join(root, 'pitfalls.md'), 'utf8'), /Check the expected value/);
  const retained = f.memoryCalls.filter(call => call.kind === 'retain');
  assert.equal(retained.length, 1);
  assert.equal(retained[0].metadata.runId, run.id);
  assert.equal(run.knowledgeResult.hindsightSaved, true);
}

test('local BugWatch runs from poll through Git, knowledge and notice, and deduplicates the same digest', async t => {
  const f = fixture(t, { targets: { repositories: [] } });
  const { watch, poll, run } = await runWatch(f);
  assert.equal(poll.detected, 1);
  assert.equal(poll.referenceDocsCount, 1);
  assert.equal(poll.watch.lastMaterialDigest, 'material-1');
  assert.equal(poll.watch.lastError, null);
  assert.ok(poll.watch.lastPolledAt);
  assert.equal(run.state, 'completed');
  assert.equal(run.e2eResult.passed, true);
  assert.equal(run.mergeResults[0].state, 'merged');
  assert.equal(f.agentCalls[0].cwd, f.repos[0].root);
  assert.match(f.agentCalls[0].prompt, /Previous fix evidence/);
  assert.match(f.agentCalls[0].prompt, /The expected value is fixed/);
  assertLanded(f.repos[0]);
  assert.equal(existsSync(run.workspaces[0].path), false);
  assertKnowledge(f, watch, run);
  assert.equal(f.notices[0].title, 'BugWatch 已完成');
  assert.deepEqual(f.notices[0].target, f.store.target(f.config.ownerOpenId));
  assert.deepEqual(new Set(f.events.map(event => event.state)), new Set(['queued', 'context_loading', 'analyzing', 'fixing', 'verifying', 'merging', 'knowledge_sync', 'completed']));
  assert.deepEqual(f.store.db.prepare('SELECT data FROM wb_events ORDER BY seq').all().map(row => JSON.parse(row.data)), f.events);
  assert.deepEqual((await f.service.pollWatch(watch.id)).createdRunIds, []);
  assert.equal(f.pollCount, 2);
  assert.equal(f.agentCalls.length, 2);
  assert.equal(f.service.listRuns(watch.id).length, 1);
  assert.ok((await f.service.listKnowledgeFiles(watch.id)).some(file => file.path === 'bugs/BUG-101.md'));
  const file = await f.service.readKnowledgeFile(watch.id, 'bugs/BUG-101.md');
  assert.match(file.content, /Wrong initial value/);
});

test('multi-repository analysis uses the project directory and includes target branch evidence for every repository', async t => {
  const f = fixture(t, { count: 2, agent: () => JSON.stringify(fixedAnalysis),
    targets: { writeback: { autoCloseAlreadyFixed: false } } });
  const { run } = await runWatch(f);
  assert.equal(run.state, 'completed');
  assert.equal(f.agentCalls.length, 1);
  const [call] = f.agentCalls;
  assert.equal(call.mode, 'inspect');
  assert.equal(call.cwd, f.config.projects.p);
  assert.match(call.prompt, /第一步必须先核查.*origin\/dev-trs-zyk/);
  for (const repo of f.repos) {
    assert.ok(call.prompt.includes(JSON.stringify({ repo: repo.root, targetHead: repo.targetHead,
      recentCommits: git(repo.root, ['log', '-n', '5', '--oneline', repo.targetHead]) })));
  }
  assert.equal(f.closeCalls.length, 0);
  assert.match(f.notices[0].body, /已核实解决。/);
});

test('four BugWatch runs respect a concurrency limit of two and all complete', { timeout: 10000 }, async t => {
  const bugs = Array.from({ length: 4 }, (_, i) => ({ ...bug, id: String(101 + i) }));
  const firstTwo = Promise.withResolvers(), release = Promise.withResolvers();
  let active = 0, peak = 0;
  const f = fixture(t, { bugs, maxConcurrentRuns: 2, targets: { writeback: { autoCloseAlreadyFixed: false } },
    async agent() {
      peak = Math.max(peak, ++active);
      if (active === 2) firstTwo.resolve();
      try { await release.promise; return JSON.stringify(fixedAnalysis); }
      finally { active--; }
    } });
  const watch = f.service.saveWatch(f.input);
  const { createdRunIds: ids } = await f.service.pollWatch(watch.id);
  try {
    await firstTwo.promise;
    assert.equal(ids.length, 4);
    assert.deepEqual(ids.map(id => f.service.getRun(id).state), ['analyzing', 'analyzing', 'queued', 'queued']);
    assert.equal(f.service.executeRun(ids[2]), f.service.executeRun(ids[2]));
  } finally { release.resolve(); }
  await f.service.idle();
  assert.equal(peak, 2);
  assert.equal(f.agentCalls.length, 4);
  assert.deepEqual(ids.map(id => f.service.getRun(id).state), Array(4).fill('completed'));
});

test('queued BugWatch runs can be cancelled and are cleared at shutdown without starting', async t => {
  const bugs = Array.from({ length: 3 }, (_, i) => ({ ...bug, id: String(101 + i) }));
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const f = fixture(t, { bugs, maxConcurrentRuns: 1, async agent() {
    started.resolve();
    await release.promise;
    return JSON.stringify(fixedAnalysis);
  } });
  const watch = f.service.saveWatch(f.input);
  const { createdRunIds: [, cancelled, shutdown] } = await f.service.pollWatch(watch.id);
  try {
    await started.promise;
    const queued = f.service.executeRun(cancelled);
    assert.equal((await f.service.cancelRun(cancelled)).state, 'cancelled');
    assert.equal((await queued).state, 'cancelled');
    f.service.close();
  } finally { release.resolve(); }
  await f.service.idle();
  assert.equal(f.service.getRun(shutdown).state, 'cancelled');
  assert.equal(f.agentCalls.length, 1);
});

test('verified fixes skip code changes and merge, close Meegle and publish the evidence', async t => {
  const f = fixture(t, { agent: () => JSON.stringify(fixedAnalysis),
    targets: { writeback: { enabled: true, closeTargetState: '已关闭' } } });
  const { watch, run } = await runWatch(f);
  assert.equal(run.state, 'completed');
  assert.equal(run.resolution, 'already_fixed');
  assert.equal(run.alreadyFixed, true);
  assert.equal(run.alreadyFixedEvidence, fixedAnalysis.alreadyFixedEvidence);
  assert.equal(run.writebackState, 'completed');
  assert.equal(run.closeResult.finalStateName, '已关闭');
  assert.equal(f.closeCalls.length, 1);
  assert.deepEqual(f.closeCalls[0], { watchId: watch.id, id: bug.id, targetState: '已关闭',
    comment: `BugWatch 已核实缺陷在 origin/${targetBranch} 修复。\n证据：${fixedAnalysis.alreadyFixedEvidence}` });
  assert.equal(f.previews.length, 0);
  assert.deepEqual(f.agentCalls.map(call => call.mode), ['inspect']);
  assert.deepEqual(run.workspaces, []);
  assert.deepEqual(run.mergeResults, []);
  assert.equal(run.e2eResult, undefined);
  assert.equal(git(f.repos[0].root, ['branch', '--list', 'fix/*']), '');
  assert.equal(git(f.repos[0].remote, ['rev-parse', targetBranch]), f.repos[0].targetHead);
  assert.deepEqual(f.events.map(event => event.state), ['queued', 'context_loading', 'analyzing', 'closing', 'knowledge_sync', 'knowledge_sync', 'completed']);
  assertKnowledge(f, watch, run);
  const { content } = await f.service.readKnowledgeFile(watch.id, 'bugs/BUG-101.md');
  assert.match(content, /- 处理结果: 已在代码核实修复并关闭（已关闭）/);
  assert.ok(content.includes(`## 已修复核验证据\n\n${fixedAnalysis.alreadyFixedEvidence}`));
  assert.ok(f.notices[0].body.includes(`已核实解决并关闭。\n证据：${fixedAnalysis.alreadyFixedEvidence}`));
  const gateway = { ...f.gateway, bugWatch: f.service };
  const [summary] = bugWatchOverview(gateway).runs;
  assert.equal(summary.resolution, run.resolution);
  assert.equal(summary.alreadyFixed, true);
  assert.deepEqual(summary.closeResult, run.closeResult);
  assert.equal(bugWatchRunDetail(gateway, run.id).run.alreadyFixedEvidence, run.alreadyFixedEvidence);
});

test('claimed fixes with low confidence or no evidence are blocked without closing', async t => {
  for (const overrides of [{ confidence: 'low' }, { alreadyFixedEvidence: undefined }, { alreadyFixedEvidence: '  ' }]) {
    const f = fixture(t, { agent: () => JSON.stringify({ ...fixedAnalysis, ...overrides }) });
    const { run } = await runWatch(f);
    assert.equal(run.state, 'blocked');
    assert.match(run.error, /核验证据缺失或置信度不足/);
    assert.equal(f.closeCalls.length, 0);
    assert.equal(run.knowledgeResult, undefined);
    assert.deepEqual(run.workspaces, []);
  }
});

test('a rejected close blocks while an uncertain close remains unknown', async t => {
  for (const [code, expected] of [['missing_required_fields', 'blocked'], ['timeout', 'unknown']]) {
    const f = fixture(t, { agent: () => JSON.stringify(fixedAnalysis) });
    f.monitor.closeResolvedBug = async () => { throw Object.assign(new Error(code), { code }); };
    const { run } = await runWatch(f);
    assert.equal(run.state, expected);
    assert.equal(run.interruptedState, 'closing');
    assert.equal(run.knowledgeResult, undefined);
  }
});

test('failed local E2E feeds stderr back to a second fix in the same worktree', async t => {
  const f = fixture(t, { agent(input, calls) {
    if (input.mode === 'inspect') return JSON.stringify(analysis);
    const writes = calls.filter(call => call.mode === 'write');
    if (writes.length === 2) {
      assert.equal(input.cwd, writes[0].cwd);
      assert.match(input.prompt, /E2E: value is not fixed/);
    }
    writeFileSync(join(input.cwd, 'value.txt'), writes.length === 1 ? 'still broken\n' : 'fixed\n');
  } });
  const { run } = await runWatch(f);
  assert.equal(run.state, 'completed');
  assert.equal(run.fixAttempt, 2);
  assert.deepEqual(run.e2eAttempts.map(result => result.passed), [false, true]);
  assert.match(run.e2eAttempts[0].evidence.stderr, /value is not fixed/);
  assertLanded(f.repos[0]);
});

test('cancel aborts a live fix and an explicit retry resumes the saved worktree', async t => {
  const fixing = Promise.withResolvers();
  const f = fixture(t, { async agent(input, calls) {
    if (input.mode === 'inspect') return JSON.stringify(analysis);
    if (calls.length === 2) {
      fixing.resolve(input.cwd);
      await new Promise((_, reject) => input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true }));
    } else writeFileSync(join(input.cwd, 'value.txt'), 'fixed\n');
  } });
  const watch = f.service.saveWatch(f.input);
  const { createdRunIds: [id] } = await f.service.pollWatch(watch.id);
  const cwd = await fixing.promise;
  const cancelled = await f.service.cancelRun(id);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(git(f.repos[0].remote, ['rev-parse', targetBranch]), f.repos[0].targetHead);
  const completed = await f.service.retryRun(id);
  assert.equal(completed.state, 'completed');
  assert.equal(f.agentCalls.at(-1).cwd, cwd);
  assert.equal(f.agentCalls.filter(call => call.mode === 'inspect').length, 1);
  assertLanded(f.repos[0]);
});

test('low-confidence analysis blocks and notifies without creating a worktree or pushing', async t => {
  const f = fixture(t, { agent(input) {
    assert.equal(input.mode, 'inspect');
    return JSON.stringify({ ...analysis, confidence: 'low' });
  } });
  const { run } = await runWatch(f);
  assert.equal(run.state, 'blocked');
  assert.match(run.error, /置信度/);
  assert.deepEqual(run.workspaces, []);
  assert.equal(git(f.repos[0].root, ['branch', '--list', 'fix/*']), '');
  assert.equal(git(f.repos[0].remote, ['rev-parse', targetBranch]), f.repos[0].targetHead);
  assert.equal(f.notices[0].title, 'BugWatch 已阻塞');
});

test('merge conflict leaves the target untouched and keeps the fix worktree', async t => {
  const f = fixture(t, { conflict: true });
  const { run } = await runWatch(f);
  assert.equal(run.state, 'blocked');
  assert.equal(run.mergeResults[0].state, 'conflict');
  assert.deepEqual(run.mergeResults[0].conflictedFiles, ['value.txt']);
  assert.equal(git(f.repos[0].remote, ['rev-parse', targetBranch]), f.repos[0].targetHead);
  assert.equal(git(f.repos[0].remote, ['show', `${targetBranch}:value.txt`]), 'target-only');
  assert.equal(existsSync(run.workspaces[0].path), true);
  assert.equal(f.notices[0].title, 'BugWatch 已阻塞');
});

test('deployed mode pushes the fix, deploys to QA, validates E2E evidence, then merges', async t => {
  const f = fixture(t, { async deployer(input) {
    const repo = f.repos[0];
    assert.equal(input.environment, 'qa');
    assert.equal(input.provider, 'flux');
    assert.equal(input.target.job, 'payments-qa');
    assert.equal(git(repo.remote, ['rev-parse', input.branch]), input.commit);
    assert.equal(git(repo.remote, ['rev-parse', targetBranch]), repo.targetHead);
    writeFileSync(join(f.dir, 'deployed'), input.commit);
    return { state: 'deployed' };
  } });
  const environmentFile = join(f.dir, 'qa.json'), scenariosFile = join(f.dir, 'scenarios.json');
  writeFileSync(environmentFile, JSON.stringify({ environment: 'qa', marker: join(f.dir, 'deployed') }));
  writeFileSync(scenariosFile, JSON.stringify({ expected: 'fixed\n' }));
  const script = `
    const fs = require('node:fs'), assert = require('node:assert/strict');
    const arg = flag => process.argv[process.argv.indexOf(flag) + 1];
    const environment = JSON.parse(fs.readFileSync(arg('--environment'), 'utf8'));
    const scenarios = JSON.parse(fs.readFileSync(arg('--scenarios'), 'utf8'));
    const deployed = fs.readFileSync(environment.marker, 'utf8');
    assert.equal(environment.environment, 'qa');
    assert.equal(fs.readFileSync('value.txt', 'utf8'), scenarios.expected);
    fs.writeFileSync(arg('--report'), JSON.stringify({ passed: true, runId: arg('--run-id'), deployed }));
  `;
  const input = { ...f.input, e2e: { mode: 'deployed', deployed: {
    environment: 'qa', targets: [{ repoPath: 'repo-0', job: 'payments-qa', endpoint: 'https://qa.example.test' }],
    acceptance: { command: [process.execPath, '-e', script, '--'], environmentFile, scenariosFile },
  } } };
  const { watch, run } = await runWatch(f, input);
  assert.equal(run.state, 'completed');
  assert.equal(run.deployResults[0].state, 'deployed');
  assert.equal(run.e2eResult.evidence.report.deployed, run.fixCommit);
  assert.equal(run.e2eResult.evidence.report.runId, run.id + '-1');
  assertLanded(f.repos[0]);
  assertKnowledge(f, watch, run);
});

test('two repositories recover an unknown merge with remote proof and explicit Meegle confirmation', async t => {
  const f = fixture(t, { count: 2, targets: { writeback: { enabled: true, targetState: 'resolved' } } });
  const { ownership } = f.service;
  let lock;
  f.service.branchMerge = new class extends BranchMerge {
    async mergeAndPush(input) {
      const result = await super.mergeAndPush(input);
      if (input.repoIndex === 0) return result;
      const resourceKey = `git-ref:${remoteIdentity(f.repos[1].remote)}:refs/heads/${targetBranch}`;
      lock = ownership.claim(resourceKey, 'bugwatch', input.runId);
      return { ...result, state: 'unknown', resourceKey, ownerGeneration: lock.generation };
    }
  }({ config: f.config, ownership });
  const { watch, run } = await runWatch(f);
  assert.equal(run.state, 'unknown');
  assert.deepEqual(run.mergeResults.map(item => item.state), ['merged', 'unknown']);
  assert.equal(run.mergeResults[1].ownerGeneration, lock.generation);
  assert.equal(ownership.get(lock.resource_key).active, 1);
  assert.equal(f.previews.length, 0);
  assert.equal(f.memoryCalls.filter(call => call.kind === 'retain').length, 0);
  assert.equal(f.notices[0].title, 'BugWatch 待核实');
  for (const [index, ws] of run.workspaces.entries()) {
    assertLanded(f.repos[index]);
    assert.ok(existsSync(ws.path));
  }
  const completed = await f.service.inspectRun(run.id);
  assert.equal(completed.state, 'completed');
  assert.ok(completed.mergeResults.every(item => item.inspection.landed));
  assert.equal(ownership.get(lock.resource_key).active, 0);
  assert.ok(completed.workspaces.every(ws => !existsSync(ws.path)));
  assertKnowledge(f, watch, completed);
  assert.deepEqual(completed.writebackPreview, f.previews[0]);
  assert.equal(f.writebacks.length, 0);
  const preview = await f.service.previewWriteback(run.id, { comment: 'Verified fix' });
  await assert.rejects(f.service.confirmWriteback(run.id, completed.writebackPreview), { code: 'invalid_writeback' });
  assert.deepEqual(await f.service.confirmWriteback(run.id, preview), { comment: { success: true } });
  assert.deepEqual(f.writebacks, [{ watchId: watch.id, id: bug.id, preview }]);
  await assert.rejects(f.service.confirmWriteback(run.id, preview), { code: 'invalid_writeback' });
});

test('configuration validates bounds and risk gates, and parses only JSON objects from the final block', t => {
  const f = fixture(t);
  const config = validateBugWatchConfig({ ...f.input, e2e: { ...f.input.e2e, deployed: { targets: [{ repoPath: 'draft' }] } } }, f.config);
  assert.equal(config.e2e.mode, 'local');
  assert.equal(config.e2e.maxFixAttempts, 3);
  assert.equal(config.meegle.pollIntervalSeconds, 120);
  assert.equal(config.agent, 'codex');
  assert.equal(config.knowledge.markdown.rootPath, '');
  assert.deepEqual(config.writeback, { enabled: false, targetState: null, autoCloseAlreadyFixed: true, closeTargetState: null });
  assert.deepEqual(config.repositories, [f.repos[0].root]);
  assert.throws(() => validateBugWatchConfig({ ...f.input, git: { ...f.input.git, targetBranch: 'MAIN' } }, f.config), { code: 'protected_branch' });
  const deployed = environment => ({ ...f.input, e2e: { mode: 'deployed', deployed: { environment } } });
  for (const environment of [' prod ', 'Production', 'live']) {
    assert.throws(() => validateBugWatchConfig(deployed(environment), f.config), { code: 'protected_environment' });
  }
  assert.throws(() => validateBugWatchConfig(deployed('qa'), f.config), { code: 'invalid_bug_watch' });
  assert.throws(() => validateBugWatchConfig({ ...f.input, repositories: [f.repos[0].remote] }, f.config), { code: 'invalid_repository' });
  assert.throws(() => validateBugWatchConfig({ ...f.input, e2e: { ...f.input.e2e, maxFixAttempts: 6 } }, f.config), { code: 'invalid_bug_watch' });
  assert.throws(() => validateBugWatchConfig({ ...f.input, maxConcurrentRuns: 0 }, f.config), { code: 'invalid_bug_watch' });
  assert.throws(() => validateBugWatchConfig({ ...f.input, maxConcurrentRuns: 11 }, f.config), { code: 'invalid_bug_watch' });
  assert.equal(validateBugWatchConfig({ ...f.input, maxConcurrentRuns: 1 }, f.config).maxConcurrentRuns, 1);
  assert.deepEqual(parseJsonBlock('{"x":0}'), { x: 0 });
  assert.deepEqual(parseJsonBlock('\`\`\`json\n{"x":1}\n\`\`\`\n\`\`\`json\n{"x":2}\n\`\`\`'), { x: 2 });
  assert.equal(parseJsonBlock('\`\`\`json\n{}\n\`\`\`\n\`\`\`json\nbad\n\`\`\`'), null);
  assert.equal(parseJsonBlock('[1]'), null);
});

test('SQLite CAS, watch filtering and restart recovery keep side effects unknown', async t => {
  const f = fixture(t);
  const watch = f.service.saveWatch(f.input);
  const other = f.service.saveWatch(f.input);
  const changed = f.service.toggleWatch(watch.id, false);
  assert.equal(changed.revision, watch.revision + 1);
  assert.throws(() => f.store.saveBugWatch(watch, watch.revision), /状态已变化/);
  const insert = (state, digest, watchId = watch.id) => f.store.saveBugWatchRun({
    id: randomUUID(), workItemId: bug.id, watchId, contentDigest: digest, state,
  });
  const fixing = insert('fixing', 'a'), deploying = insert('deploying', 'b'), merging = insert('merging', 'c');
  const completed = insert('completed', 'a', other.id);
  assert.throws(() => insert('queued', 'a'), /UNIQUE constraint failed/);
  assert.equal(f.store.findBugWatchRunByDigest(watch.id, bug.id, 'a').id, fixing.id);
  const reopened = new Store(f.config.stateDir, f.config);
  try {
    const recovered = new BugWatchService({ store: reopened, config: f.config, monitor: f.monitor });
    recovered.recover();
    assert.equal(recovered.getRun(fixing.id).state, 'blocked');
    assert.match(recovered.getRun(fixing.id).error, /可重试/);
    assert.equal(recovered.getRun(deploying.id).state, 'unknown');
    assert.equal(recovered.getRun(merging.id).state, 'unknown');
    assert.equal(recovered.getRun(completed.id).revision, completed.revision);
    assert.equal(recovered.listRuns(watch.id).length, 3);
    assert.equal(recovered.listRuns().length, 4);
    assert.equal(recovered.deleteWatch(other.id), true);
    assert.equal(recovered.deleteWatch(other.id), false);
    assert.equal(recovered.getRun(completed.id).state, 'completed');
    recovered.close();
  } finally { reopened.close(); }
});

test('per-watch maxConcurrentRuns caps parallel fixes independently of global default', async t => {
  let active = 0, peak = 0;
  const f = fixture(t, {
    bugs: ['301', '302', '303'].map(id => ({ ...bug, id, contentDigest: `d-${id}` })),
    async agent({ mode }) {
      if (mode !== 'inspect') return '';
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 25));
      active--;
      return JSON.stringify({ rootCause: 'unclear', confidence: 'low' });
    },
  });
  const watch = f.service.saveWatch({ ...f.input, maxConcurrentRuns: 1 });
  const { createdRunIds } = await f.service.pollWatch(watch.id);
  assert.equal(createdRunIds.length, 3);
  await f.service.idle();
  assert.equal(peak, 1);
  assert.equal(f.service.listRuns(watch.id).every(run => run.state === 'blocked'), true);
});
