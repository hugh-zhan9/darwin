import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HindsightMemory } from '../packages/god-integrations/hindsight.mjs';
import { KnowledgeBase, defaultKnowledgeRoot, safeSlug } from '../packages/god-integrations/knowledge-base.mjs';

const watch = { id: 'watch-1', slug: 'meegle-bugs', name: 'Meegle 修复规则', projectId: 'trade', git: { targetBranch: 'test' } };
const doc = { status: 'ok', docId: 'req-1', title: '订单 需求', url: 'https://example.test/requirements/1', digest: 'v1', markdown: '订单处理约定' };
const run = { id: 'run-1', workItemId: '42', bugTitle: '订单重复处理', workItemUrl: 'https://example.test/meegle/42',
  contentDigest: 'source-v1', requirementTitle: '订单需求', symptoms: '一笔订单产生两条记录', rootCause: '缺少幂等校验',
  affectedRepos: ['orders'], affectedFiles: ['src/order.mjs'], fixBranch: 'fix/order', fixCommit: 'abc123',
  mergeResults: [{ branch: 'test', commit: 'def456' }], e2eMode: 'black-box', e2eResult: 'passed', prevention: '重复事件必须复用原记录' };

async function fixture(t, options = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'darwin-knowledge-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const knowledge = new KnowledgeBase({ config: { stateDir }, ...options });
  return { knowledge, stateDir, root: knowledge.resolveRoot(watch) };
}

test('slug and root use the state directory or an absolute configured path', async t => {
  const { knowledge, stateDir, root } = await fixture(t);
  assert.equal(safeSlug('订单/ABC_123-测试'), '订单-ABC_123-测试');
  assert.equal(safeSlug(''), 'default');
  assert.equal(safeSlug(undefined, 'unspecified'), 'unspecified');
  assert.equal(safeSlug('中'.repeat(70)), '中'.repeat(64));
  assert.equal(root, join(stateDir, 'knowledge', 'trade', 'meegle-bugs'));
  assert.equal(defaultKnowledgeRoot(stateDir, '交易/项目', 'rule:1'), join(stateDir, 'knowledge', '交易-项目', 'rule-1'));
  assert.equal(knowledge.resolveRoot({ ...watch, slug: '' }), join(stateDir, 'knowledge', 'trade', 'watch-1'));
  const custom = rootPath => ({ ...watch, knowledge: { markdown: { rootPath } } });
  assert.equal(knowledge.resolveRoot(custom('')), root);
  assert.equal(knowledge.resolveRoot(custom(join(stateDir, 'custom'))), join(stateDir, 'custom'));
  assert.equal(knowledge.resolveRoot(custom('~/custom')), join(homedir(), 'custom'));
  assert.throws(() => knowledge.resolveRoot(custom('relative/custom')), /绝对路径/);
  assert.throws(() => knowledge.resolveRoot(custom(`${stateDir}/bad\0path`)), /空字符/);
});

test('requirements sync only eligible documents, skip the same digest, and retain the index', async t => {
  let time = 0;
  const { knowledge, root } = await fixture(t, { now: () => time });
  const result = await knowledge.syncRequirementDocs(watch, [doc,
    { ...doc, status: 'partial', title: '', docId: 'req-2' },
    { ...doc, status: 'failed', title: 'ignored' }, { ...doc, markdown: '', title: 'empty' }]);
  const first = join('requirements', '订单-需求.md');
  assert.deepEqual(result, { root, synced: 2, files: [first, join('requirements', 'req-2.md')] });
  const original = await readFile(join(root, first), 'utf8');
  assert.match(original, /title: "订单 需求"\nurl: "https:\/\/example\.test\/requirements\/1"\ndigest: "v1"\nsyncedAt: 1970-01-01T00:00:00\.000Z\n---\n\n订单处理约定/);
  time += 1000;
  assert.deepEqual(await knowledge.syncRequirementDocs(watch, [doc]), { root, synced: 0, files: [] });
  assert.equal(await readFile(join(root, first), 'utf8'), original);
  assert.equal((await knowledge.syncRequirementDocs(watch, [{ ...doc, digest: 'v2', markdown: '更新内容' }])).synced, 1);
  assert.match(await readFile(join(root, first), 'utf8'), /digest: "v2"\nsyncedAt: 1970-01-01T00:00:01\.000Z\n---\n\n更新内容/);
  const index = await readFile(join(root, 'README.md'), 'utf8');
  assert.match(index, /requirements\/订单-需求\.md/);
  assert.match(index, /requirements\/req-2\.md/);
  assert.doesNotMatch(index, /ignored|empty/);
  assert.deepEqual(await knowledge.syncRequirementDocs({ ...watch, knowledge: { markdown: { enabled: false } } }, [doc]),
    { synced: 0, root: null });
});

test('recordBugFix writes Markdown and sends a stable Hindsight document ID', async t => {
  const payloads = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, 'http://memory.example.test/v1/default/banks/test/memories');
    payloads.push(JSON.parse(request.body).items[0]);
    return Response.json({ success: true });
  });
  const memory = new HindsightMemory({ config: { memory: { hindsight: { apiUrl: 'http://memory.example.test', bankId: 'test' } } }, env: {} });
  const { knowledge, root } = await fixture(t, { memory });
  await knowledge.syncRequirementDocs(watch, [doc]);
  const bugFile = join('bugs', 'BUG-42.md');
  assert.deepEqual(await knowledge.recordBugFix(watch, run), { root, markdownFiles: [bugFile, 'pitfalls.md', 'README.md'],
    hindsightSaved: true, hindsightError: null });
  const { content } = await knowledge.readFile(watch, bugFile);
  for (const value of ['BUG-42', run.bugTitle, run.workItemUrl, watch.name, run.requirementTitle, run.symptoms, run.rootCause,
    'orders', 'src/order.mjs', run.fixBranch, run.fixCommit, 'test', 'def456', run.e2eMode, run.e2eResult, run.prevention]) {
    assert.ok(content.includes(value), value);
  }
  await knowledge.recordBugFix(watch, { ...run, id: 'run-2', prevention: '使用唯一索引' });
  await knowledge.recordBugFix(watch, { ...run, workItemId: '43', bugTitle: '另一个 Bug', contentDigest: 'source-v2' });
  const pitfalls = await readFile(join(root, 'pitfalls.md'), 'utf8');
  assert.equal(pitfalls.match(/<!-- bug:42 -->/g).length, 1);
  assert.match(pitfalls, /<!-- bug:42 -->\n- .*使用唯一索引/);
  assert.match(pitfalls, /<!-- bug:43 -->\n- 另一个 Bug/);
  assert.match((await knowledge.readFile(watch, bugFile)).content, /使用唯一索引/);
  const index = await readFile(join(root, 'README.md'), 'utf8');
  assert.match(index, /Meegle 修复规则/);
  assert.match(index, /requirements\/订单-需求\.md/);
  assert.match(index, /\[BUG-42\]\(bugs\/BUG-42\.md\) \| 订单重复处理/);
  assert.match(index, /\[BUG-43\]\(bugs\/BUG-43\.md\) \| 另一个 Bug/);
  assert.deepEqual(payloads.map(item => item.document_id), [
    'darwin:bugfix:trade:watch-1:42:source-v1', 'darwin:bugfix:trade:watch-1:42:source-v1', 'darwin:bugfix:trade:watch-1:43:source-v2'
  ]);
  assert.equal(payloads[0].content, `[BugFix] ${run.bugTitle}\n\n${content}`);
  assert.equal(payloads[0].context, 'note');
  assert.deepEqual(payloads[0].tags, ['darwin', 'project:trade', 'bug-fix', 'watch:watch-1', 'bug:42']);
  assert.deepEqual(payloads[0].metadata, { watchId: watch.id, runId: run.id, workItemId: run.workItemId,
    targetBranch: 'test', mergeCommits: JSON.stringify(run.mergeResults), title: `[BugFix] ${run.bugTitle}` });
  await memory.retain({ title: 'manual', content: 'note', documentId: '  manual-id  ' });
  await memory.retain({ title: 'manual', content: 'note', documentId: '  ' });
  assert.equal(payloads[3].document_id, 'manual-id');
  assert.match(payloads[4].document_id, /^[a-f0-9-]{36}$/);
});

test('Hindsight failure preserves the local result and both destinations can be disabled', async t => {
  let calls = 0;
  const { knowledge, root } = await fixture(t, { memory: { async retain() { calls++; throw new Error('offline'); } } });
  const result = await knowledge.recordBugFix(watch, run);
  assert.equal(result.root, root);
  assert.equal(result.hindsightSaved, false);
  assert.equal(result.hindsightError, 'offline');
  assert.match(await readFile(join(root, 'bugs', 'BUG-42.md'), 'utf8'), /缺少幂等校验/);
  const disabled = { ...watch, knowledge: { markdown: { enabled: false }, hindsight: { enabled: false } } };
  assert.deepEqual(await knowledge.recordBugFix(disabled, run), { root: null, markdownFiles: [], hindsightSaved: false, hindsightError: null });
  assert.equal(calls, 1);
});

test('recall aggregates Hindsight and Markdown, prefers recent bugs, and stays within budget', async t => {
  const queries = [];
  const memory = { async recall(input) { queries.push(input); return [{ text: '历史记忆：去重校验' }]; } };
  const { knowledge, root } = await fixture(t, { memory });
  await knowledge.syncRequirementDocs(watch, [doc]);
  await knowledge.recordBugFix({ ...watch, knowledge: { hindsight: { enabled: false } } }, run);
  for (let i = 1; i <= 5; i++) {
    const file = join(root, 'bugs', `BUG-old-${i}.md`);
    await writeFile(file, `旧复盘 ${i}`);
    await utimes(file, i, i);
  }
  const bug = { title: '重复下单', description: '同一订单被处理两次', id: '43' };
  const recall = await knowledge.recallForBug(watch, bug);
  assert.deepEqual(queries, [{ projectId: watch.projectId, query: '重复下单\n同一订单被处理两次\n43', limit: 8 }]);
  assert.equal(recall.hindsightCount, 1);
  assert.match(recall.text, /^历史知识只读参考，以当前代码和需求文档为准。/);
  for (const text of ['历史记忆：去重校验', run.prevention, doc.markdown, run.rootCause]) assert.ok(recall.text.includes(text));
  assert.deepEqual(recall.localFiles, ['pitfalls.md', join('requirements', '订单-需求.md'), join('bugs', 'BUG-42.md'),
    ...[5, 4, 3, 2].map(i => join('bugs', `BUG-old-${i}.md`))]);
  assert.equal((await knowledge.recallForBug(watch, bug, { maxChars: 120 })).text.length, 120);
  assert.equal((await knowledge.recallForBug(watch, bug, { maxChars: 0 })).text, '');
  memory.recall = async () => { throw new Error('offline'); };
  const offline = await knowledge.recallForBug(watch, bug);
  assert.equal(offline.hindsightCount, 0);
  assert.deepEqual(offline.localFiles, recall.localFiles);
  const invalidRoot = { ...watch, knowledge: { markdown: { rootPath: 'invalid' } } };
  const logs = [];
  const reader = new KnowledgeBase({ config: knowledge.config, memory: { async recall() { return [{ text: '历史记忆' }]; } },
    log: message => logs.push(message) });
  assert.match((await reader.recallForBug(invalidRoot, bug)).text, /历史记忆/);
  assert.equal(logs.length, 1);
});

test('listFiles caps Markdown results and readFile rejects traversal and symbolic links', async t => {
  const { knowledge, stateDir, root } = await fixture(t);
  assert.deepEqual(await knowledge.listFiles(watch), []);
  await knowledge.syncRequirementDocs(watch, [doc]);
  await writeFile(join(root, 'ignore.txt'), 'not Markdown');
  const outside = join(stateDir, 'outside.md');
  await writeFile(outside, 'outside');
  await symlink(outside, join(root, 'link.md'));
  await symlink(stateDir, join(root, 'linked-dir'), 'dir');
  const files = await knowledge.listFiles(watch);
  assert.deepEqual(files.map(file => file.path).sort(), ['README.md', join('requirements', '订单-需求.md')]);
  const read = await knowledge.readFile(watch, files[0].path);
  assert.deepEqual({ path: read.path, size: Buffer.byteLength(read.content), updatedAt: read.updatedAt }, files[0]);
  for (const path of ['../outside.md', 'requirements/../README.md', outside, 'ignore.txt', 'bad\0name.md', 'link.md', 'linked-dir/outside.md']) {
    await assert.rejects(knowledge.readFile(watch, path), /路径/);
  }
  const linkedRoot = { ...watch, knowledge: { markdown: { rootPath: join(root, 'linked-dir') } } };
  assert.deepEqual(await knowledge.listFiles(linkedRoot), []);
  await assert.rejects(knowledge.readFile(linkedRoot, 'outside.md'), /符号链接/);
  const extra = join(root, 'extra');
  await mkdir(extra);
  await Promise.all(Array.from({ length: 201 }, (_, i) => writeFile(join(extra, `${i}.md`), 'note')));
  assert.equal((await knowledge.listFiles(watch)).length, 200);
});
