import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  defaultHistoryPath, findRelevantAlternatives, formatAlternativesMarkdown, listAlternatives, recordAlternative, updateAlternative,
} from '../src/darwin-history.mjs';

function historyPath(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'darwin-history-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return defaultHistoryPath({ cwd });
}

test('records alternatives in a local JSON file and filters by project and keyword', async t => {
  const storePath = historyPath(t);
  assert.equal(defaultHistoryPath({ stateDir: '/state', cwd: '/work' }), '/state/darwin-alternatives.json');
  assert.equal(defaultHistoryPath({ cwd: '/work' }), '/work/.darwin/alternatives.json');
  assert.deepEqual(await listAlternatives({ storePath }), []);

  const item = await recordAlternative({
    storePath, project: 'god', topic: '缓存策略', chosen: '本地缓存', alternative: 'Redis', reason: '暂无共享需求',
  });
  assert.deepEqual(item, {
    id: item.id, project: 'god', topic: '缓存策略', chosen: '本地缓存', alternative: 'Redis',
    reason: '暂无共享需求', reopenWhen: '', files: [], status: 'shelved', note: '',
    createdAt: item.createdAt, updatedAt: item.createdAt,
  });
  assert.match(item.id, /^[a-f0-9]{8}$/);
  assert.equal(new Date(item.createdAt).toISOString(), item.createdAt);
  assert.deepEqual(JSON.parse(readFileSync(storePath, 'utf8')), { version: 1, items: [item] });

  await recordAlternative({ storePath, project: 'other', topic: 'Redis 集群', alternative: '哨兵' });
  await recordAlternative({ storePath, project: 'god', topic: '事件格式', alternative: 'Protobuf' });
  assert.deepEqual(await listAlternatives({ storePath, project: 'god', query: 'redis' }), [item]);
  assert.deepEqual(await listAlternatives({ storePath, query: '共享需求' }), [item]);
});

test('validates required input and updates status, note and recency', async t => {
  const storePath = historyPath(t);
  const input = { storePath, project: 'god', topic: '索引', alternative: '覆盖索引' };
  await assert.rejects(async () => recordAlternative({ ...input, topic: ' ' }), /topic/);
  await assert.rejects(async () => recordAlternative({ ...input, alternative: ' ' }), /alternative/);
  const first = await recordAlternative(input);
  const second = await recordAlternative({ ...input, topic: '队列' });
  assert.deepEqual((await listAlternatives({ storePath })).map(item => item.id), [second.id, first.id]);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(first.createdAt).getTime() + 60_000 });

  const reopened = await updateAlternative({ storePath, id: first.id, status: 'reopened', note: '流量增长' });
  assert.equal(reopened.status, 'reopened');
  assert.equal(reopened.note, '流量增长');
  assert.equal(reopened.createdAt, first.createdAt);
  assert.ok(reopened.updatedAt > first.updatedAt);
  assert.deepEqual(await listAlternatives({ storePath, status: 'reopened' }), [reopened]);
  assert.equal((await listAlternatives({ storePath }))[0].id, first.id);

  const adopted = await updateAlternative({ storePath, id: first.id, status: 'adopted' });
  assert.equal(adopted.status, 'adopted');
  assert.equal(adopted.note, '流量增长');
  await assert.rejects(async () => updateAlternative({ storePath, id: first.id, status: 'invalid' }), /状态/);
  await assert.rejects(async () => updateAlternative({ storePath, id: 'deadbeef', status: 'adopted' }), /deadbeef/);
  assert.deepEqual(await listAlternatives({ storePath, status: 'adopted' }), [adopted]);
});

test('ranks shelved alternatives by Chinese and English query terms across their fields', async t => {
  const storePath = historyPath(t);
  const input = { storePath, project: 'god' };
  const best = await recordAlternative({
    ...input, topic: '存储', alternative: '共享存储', reason: '迁移 Redis', reopenWhen: '网关需要扩容', files: ['src/cache.mjs'],
  });
  const weaker = await recordAlternative({ ...input, topic: 'Redis', alternative: '哨兵' });
  const newest = await recordAlternative({ ...input, topic: '审计', chosen: 'Redis 网关', alternative: '保留日志' });
  const reopened = await recordAlternative({ ...input, topic: '网关扩容', alternative: 'Redis', files: ['src/cache.mjs'] });
  await updateAlternative({ storePath, id: reopened.id, status: 'reopened' });
  await recordAlternative({ ...input, project: 'other', topic: '网关扩容', alternative: 'Redis cache' });

  const search = { ...input, query: '网关扩容 REDIS cache' };
  assert.deepEqual(await findRelevantAlternatives(search), [best, weaker]);
  assert.deepEqual(await findRelevantAlternatives({ ...search, limit: 1 }), [best]);
  assert.deepEqual(await findRelevantAlternatives(input), [newest, weaker, best]);
  assert.deepEqual(await findRelevantAlternatives({ ...input, query: 'Protobuf' }), []);
});

test('retains the locally saved decision in Hindsight without waiting for it', async t => {
  const storePath = historyPath(t);
  const calls = [];
  const { promise, resolve } = Promise.withResolvers();
  const item = await recordAlternative({
    storePath, project: 'god', topic: '缓存策略', chosen: '本地缓存', alternative: 'Redis',
    reason: '暂无共享需求', reopenWhen: '新增共享服务', files: ['src/cache.mjs'],
    hindsight: { retain(payload) {
      calls.push({ payload, saved: JSON.parse(readFileSync(storePath, 'utf8')).items[0] });
      return promise;
    } },
  });
  resolve();

  const markdown = formatAlternativesMarkdown([item]);
  for (const part of [item.id, 'shelved', '缓存策略', '已选', '本地缓存', '未选', 'Redis', '放弃原因', '暂无共享需求', '重开条件', '新增共享服务']) {
    assert.ok(markdown.includes(part), `缺少 ${part}`);
  }
  assert.match(markdown, /^- /);
  assert.deepEqual(calls, [{ saved: item, payload: {
    projectId: 'god', title: '未发生的历史：缓存策略', content: markdown,
    kind: 'decision', tags: ['alternative', 'unwritten-history'],
  } }]);
});

test('Hindsight failures do not affect the saved record', async t => {
  const storePath = historyPath(t);
  const calls = [];
  const item = await recordAlternative({
    storePath, project: 'god', topic: '缓存策略', alternative: 'Redis',
    hindsight: { async retain({ title }) {
      calls.push(title);
      throw new Error('Hindsight unavailable');
    } },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['未发生的历史：缓存策略']);
  assert.deepEqual(await listAlternatives({ storePath }), [item]);
});
