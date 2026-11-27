import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function defaultHistoryPath({ stateDir, cwd = process.cwd() } = {}) {
  return stateDir ? join(stateDir, 'darwin-alternatives.json') : join(cwd, '.darwin', 'alternatives.json');
}

function readStore(storePath) {
  try {
    return JSON.parse(readFileSync(storePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, items: [] };
    throw error;
  }
}

function writeStore(storePath, store) {
  mkdirSync(dirname(storePath), { recursive: true });
  const tmp = `${storePath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, storePath);
}

export function listAlternatives({ storePath = defaultHistoryPath(), project, query = '', status }) {
  const keyword = query.trim().toLowerCase();
  return readStore(storePath).items.filter(item =>
    (project === undefined || item.project === project) && (status === undefined || item.status === status) &&
    (!keyword || [item.id, item.topic, item.chosen, item.alternative, item.reason, item.reopenWhen, ...item.files, item.note]
      .some(value => value.toLowerCase().includes(keyword))),
  ).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function recordAlternative({
  storePath = defaultHistoryPath(), project = '', topic, chosen = '', alternative, reason = '',
  reopenWhen = '', files = [], hindsight,
}) {
  if (typeof topic !== 'string' || !topic.trim()) throw new Error('主题（topic）不能为空。');
  if (typeof alternative !== 'string' || !alternative.trim()) throw new Error('未选方案（alternative）不能为空。');

  const now = new Date().toISOString();
  const item = {
    id: randomBytes(4).toString('hex'), project, topic: topic.trim(), chosen, alternative: alternative.trim(), reason,
    reopenWhen, files, status: 'shelved', note: '', createdAt: now, updatedAt: now,
  };
  const store = readStore(storePath);
  store.items.unshift(item);
  writeStore(storePath, store);
  if (typeof hindsight?.retain === 'function') {
    void Promise.resolve().then(() => hindsight.retain({
      projectId: project, title: `未发生的历史：${item.topic}`, content: formatAlternativesMarkdown([item]),
      kind: 'decision', tags: ['alternative', 'unwritten-history'],
    })).catch(() => {});
  }
  return item;
}

export function updateAlternative({ storePath = defaultHistoryPath(), id, status, note }) {
  if (!['shelved', 'reopened', 'adopted'].includes(status)) throw new Error(`无效的历史状态：${status}`);
  const store = readStore(storePath);
  const index = store.items.findIndex(item => item.id === id);
  if (index === -1) throw new Error(`找不到未发生的历史记录：${id}`);

  const [item] = store.items.splice(index, 1);
  item.status = status;
  if (note !== undefined) item.note = note;
  item.updatedAt = new Date().toISOString();
  store.items.unshift(item);
  writeStore(storePath, store);
  return item;
}

export function findRelevantAlternatives({ storePath, project, query = '', limit = 3 }) {
  const items = listAlternatives({ storePath, project, status: 'shelved' });
  const words = new Intl.Segmenter('zh', { granularity: 'word' }).segment(query.toLowerCase());
  const terms = [...new Set([...words].filter(word => word.isWordLike).map(word => word.segment))];
  if (!terms.length) return items.slice(0, limit);

  return items.map(item => {
    const haystack = [item.topic, item.alternative, item.reason, item.reopenWhen, ...item.files].join('\n').toLowerCase();
    return { item, score: terms.filter(term => haystack.includes(term)).length };
  }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score).slice(0, limit).map(({ item }) => item);
}

export function formatAlternativesMarkdown(items) {
  return items.map(item => [
    `- **${item.topic}**（\`${item.id}\` · ${item.status}）`,
    `  - 已选：${item.chosen || '未填写'}`,
    `  - 未选：${item.alternative}`,
    `  - 放弃原因：${item.reason || '未填写'}`,
    `  - 重开条件：${item.reopenWhen || '未填写'}`,
    ...(item.files.length ? [`  - 相关文件：${item.files.map(file => `\`${file}\``).join('、')}`] : []),
    ...(item.note ? [`  - 备注：${item.note}`] : []),
  ].join('\n')).join('\n\n');
}
