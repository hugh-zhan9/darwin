import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { git } from '../packages/god-core/workspaces.mjs';
import { BugWatchService } from '../packages/god-workflow/bug-watch.mjs';
import { Store } from '../src/store.mjs';

const endpoint = '/api/automation/bug-watch';

async function fixture(t, { monitor, runAgent } = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'darwin-bug-watch-api-'));
  const config = { stateDir: join(dir, 'state'), projects: { p: join(dir, 'project') } };
  const store = new Store(config.stateDir, config);
  const workflow = new EventEmitter();
  workflow.memory = { async recall() { return []; }, async retain() {} };
  const gateway = { config, store, workflow };
  const bugWatch = gateway.bugWatch = new BugWatchService({ gateway, monitor, runAgent });
  const server = new WorkbenchServer({ gateway });
  t.after(async () => {
    await server.close();
    bugWatch.close();
    await bugWatch.idle();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = await server.start();
  const ticketResponse = await fetch(origin + '/api/tickets', {
    method: 'POST', headers: { Authorization: `Bearer ${server.bootstrap}` },
  });
  assert.equal(ticketResponse.status, 200);
  const { url } = await ticketResponse.json();
  const pair = await fetch(origin + '/api/pair', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket: new URLSearchParams(new URL(url).hash.slice(1)).get('ticket') }),
  });
  assert.equal(pair.status, 200);
  const cookie = pair.headers.get('set-cookie').split(';')[0];
  const { csrf } = await pair.json();
  async function api(path = '', body, expectedStatus = 200) {
    const response = await fetch(origin + endpoint + path, body === undefined ? { headers: { Cookie: cookie } } : {
      method: 'POST', headers: { Cookie: cookie, Origin: origin, 'X-God-Csrf': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(data));
    return data;
  }
  return { api, config, dir, origin, cookie, store, workflow };
}

test('paired Workbench returns an empty BugWatch overview with available projects', async t => {
  const { api, config } = await fixture(t);
  const { agentCapabilities, ...overview } = await api();
  assert.deepEqual(agentCapabilities.map(row => row.id), overview.agents);
  assert.ok(agentCapabilities.every(row => row.domains.bugWatch && !row.available));
  assert.deepEqual(overview, {
    evolutionEnabled: false, meeglePreference: null, projectTargets: {},
    available: true, projects: ['p'], agents: ['codex', 'claude', 'pi', 'agy'],
    defaultKnowledgeBaseDir: join(config.stateDir, 'knowledge'), watches: [], runs: [],
  });
});

test('BugWatch prefill exposes only release targets and environments per workflow project', async t => {
  const { api, workflow } = await fixture(t);
  const preference = { profile: 'default', space: 'team', types: ['bug'], revision: 2 };
  const releaseTargets = [{ id: 'qa', branch: 'develop' }], environments = ['test'];
  workflow.catalog = { preferences: () => preference };
  workflow.projects = () => [{ id: 'p', root: '/private', releaseTargets, environments }, { id: 'other' }];
  const overview = await api();
  assert.deepEqual(overview.projects, ['p']);
  assert.deepEqual(overview.meeglePreference, preference);
  assert.deepEqual(overview.projectTargets, {
    p: { releaseTargets, environments }, other: { releaseTargets: [], environments: [] },
  });
});

test('BugWatch overview filters before limiting runs by their latest timestamp', async t => {
  const { api, store } = await fixture(t);
  for (let i = 1; i <= 101; i++) {
    store.saveBugWatchRun({ id: `run-${i}`, watchId: 'watch-a', createdAt: i, updatedAt: i === 1 ? 1000 : undefined });
  }
  store.saveBugWatchRun({ id: 'other-run', watchId: 'watch-b', createdAt: 2000 });
  assert.equal((await api()).runs[0].id, 'other-run');
  const { runs } = await api('?watchId=watch-a');
  assert.equal(runs.length, 100);
  assert.deepEqual(runs.slice(0, 2).map(run => run.id), ['run-1', 'run-101']);
  assert.equal(runs.at(-1).id, 'run-3');
});

test('paired Workbench manages BugWatch runs, Git fixes, writeback and knowledge', { timeout: 10000 }, async t => {
  const fixing = Promise.withResolvers();
  let fixAttempts = 0;
  const writebacks = [];
  const { api, config, dir, origin, cookie, store } = await fixture(t, {
    monitor: {
      async poll() {
        return { bugs: [{ id: '101', title: 'Incorrect value', description: 'Expected fixed',
          url: 'https://project.feishu.cn/bug/101', contentDigest: 'bug-101' }], referenceDocs: [], materialDigest: 'material-1' };
      },
      async previewWriteback(_watch, workItemId, { comment, targetState }) {
        return { workItemId, comment, targetState, transitionId: '42' };
      },
      async executeWriteback(_watch, workItemId, preview) {
        writebacks.push({ workItemId, preview });
        return { comment: { success: true } };
      },
    },
    async runAgent({ mode, cwd, signal }) {
      if (mode === 'inspect') return JSON.stringify({ rootCause: 'Wrong initial value', confidence: 'high' });
      if (++fixAttempts === 1) {
        fixing.resolve();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      writeFileSync(join(cwd, 'value.txt'), 'fixed\n');
    },
  });
  const repo = config.projects.p, remote = join(dir, 'repo.git');
  git(dir, ['init', '--bare', '-b', 'base', remote]);
  git(dir, ['init', '-b', 'base', repo]);
  writeFileSync(join(repo, 'value.txt'), 'broken\n');
  git(repo, ['add', 'value.txt']);
  git(repo, ['-c', 'user.name=BugWatch Test', '-c', 'user.email=bugwatch@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'base']);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', 'origin', 'base', 'base:qa-bugs']);

  assert.equal((await fetch(origin + endpoint)).status, 401);
  const noCsrf = await fetch(origin + endpoint + '/action', {
    method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(noCsrf.status, 403);

  const { watch, message } = await api('/action', { action: 'save_watch', watch: {
    name: 'Payments Bugs', projectId: 'p', repositories: ['.'], meegle: { space: 'space', bugType: 'bug' },
    git: { baseBranch: 'base', targetBranch: 'qa-bugs' },
    e2e: { local: { command: [process.execPath, '-e', `require('node:assert/strict').equal(require('node:fs').readFileSync('value.txt', 'utf8'), 'fixed\\n')`] } },
    writeback: { enabled: true, targetState: 'resolved' }, notifyFeishu: false,
  } });
  const root = join(config.stateDir, 'knowledge', 'p', 'Payments-Bugs');
  assert.equal(watch.resolvedKnowledgeRoot, root);
  assert.equal(message, '已保存缺陷哨兵规则。');
  assert.deepEqual((await api()).watches, [watch]);
  assert.equal((await api('/action', { action: 'toggle_watch', id: watch.id, enabled: false })).watch.enabled, false);
  assert.equal((await api('/action', { action: 'toggle_watch', id: watch.id, enabled: true })).watch.enabled, true);

  const events = await fetch(origin + '/api/events', { headers: { Cookie: cookie }, signal: t.signal });
  assert.equal(events.status, 200);
  const { detected, createdRunIds } = await api('/action', { action: 'poll_watch', id: watch.id });
  assert.equal(detected, 1);
  assert.equal(createdRunIds.length, 1);
  const [id] = createdRunIds;
  let eventText = '';
  for await (const chunk of events.body.pipeThrough(new TextDecoderStream())) {
    eventText += chunk;
    if (eventText.includes(`"runId":"${id}"`)) break;
  }
  assert.match(eventText, /event: change\ndata: {"kind":"bug_watch_run"/);
  await fixing.promise;
  assert.equal((await api('/action', { action: 'cancel_run', id })).run.state, 'cancelled');
  assert.equal(git(remote, ['show', 'qa-bugs:value.txt']), 'broken');
  assert.equal((await api('/action', { action: 'retry_run', id })).run.state, 'completed');
  assert.equal(git(remote, ['show', 'qa-bugs:value.txt']), 'fixed');

  const { run } = await api(`/runs/${id}`);
  assert.equal(run.watch.id, watch.id);
  assert.equal(run.e2eResult.passed, true);
  assert.equal(run.knowledgeResult.hindsightSaved, true);
  const { runs: [summary] } = await api(`?watchId=${watch.id}`);
  assert.equal(summary.id, id);
  assert.equal(summary.targetBranch, 'qa-bugs');
  assert.equal(summary.watchName, 'Payments Bugs');
  assert.equal(summary.projectId, 'p');
  assert.equal(summary.rootCause, 'Wrong initial value');
  assert.equal(Object.hasOwn(summary, 'watch'), false);
  assert.deepEqual((await api('?watchId=other')).runs, []);
  assert.equal((await api('/runs/missing', undefined, 404)).error.code, 'bug_watch_run_missing');

  // Simulate a restart before the merge receipt was confirmed, retaining the actual remote commit.
  store.saveBugWatchRun({ ...run, state: 'unknown', interruptedState: 'merging' }, run.revision);
  const inspected = await api('/action', { action: 'inspect_run', id });
  assert.equal(inspected.run.state, 'completed');
  assert.equal(inspected.run.mergeResults[0].inspection.landed, true);

  const { preview, run: previewed } = await api('/action', { action: 'preview_writeback', id, comment: 'Fixed in QA', targetState: 'verified' });
  assert.deepEqual(preview, { workItemId: '101', comment: 'Fixed in QA', targetState: 'verified', transitionId: '42' });
  assert.deepEqual(previewed.writebackPreview, preview);
  assert.deepEqual(writebacks, []);
  const confirmed = await api('/action', { action: 'confirm_writeback', id, preview });
  assert.equal(confirmed.run.writebackState, 'completed');
  assert.deepEqual(confirmed.result, { comment: { success: true } });
  assert.deepEqual(writebacks, [{ workItemId: '101', preview }]);

  const knowledge = await api(`/knowledge/${watch.id}`);
  assert.equal(knowledge.root, root);
  assert.ok(knowledge.files.some(file => file.path === 'bugs/BUG-101.md'));
  const { file } = await api(`/knowledge/${watch.id}?path=bugs%2FBUG-101.md`);
  assert.match(file.content, /Wrong initial value/);
  const invalidFile = await api(`/knowledge/${watch.id}?path=..%2Foutside.md`, undefined, 400);
  assert.equal(invalidFile.error.code, 'invalid_path');
  assert.match(invalidFile.error.message, /相对路径无效/);
  const missingFile = await api(`/knowledge/${watch.id}?path=bugs%2Fmissing.md`, undefined, 404);
  assert.equal(missingFile.error.code, 'knowledge_not_found');

  assert.deepEqual(await api('/action', { action: 'delete_watch', id: watch.id }), {
    deleted: true, id: watch.id, message: '已删除缺陷哨兵规则。',
  });
  assert.deepEqual((await api()).watches, []);
  assert.equal((await api('/action', { action: 'delete_watch', id: watch.id }, 404)).error.code, 'bug_watch_missing');
  assert.equal((await api(`/knowledge/${watch.id}`, undefined, 404)).error.code, 'bug_watch_missing');
  assert.equal((await api('/action', { action: 'unknown' }, 400)).error.code, 'invalid_action');
});
