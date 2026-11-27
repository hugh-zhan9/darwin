import { randomUUID } from 'node:crypto';
import { requireValue } from '../../packages/god-core/errors.mjs';

const editable = ['title', 'body', 'priority', 'labels', 'acceptance', 'state'];
function validate(row) {
  requireValue(typeof row.title === 'string' && row.title.trim() && [...row.title.trim()].length <= 200,
    'invalid_requirement', '标题须为 1–200 个字符。', 400);
  requireValue(typeof row.body === 'string', 'invalid_requirement', '正文须为文本。', 400);
  requireValue(Buffer.byteLength(row.body) <= 100 * 1024, 'invalid_requirement', '正文不得超过 100 KiB。', 413);
  requireValue(typeof row.project === 'string' && row.project.trim() && typeof row.priority === 'string' &&
    typeof row.acceptance === 'string' && Array.isArray(row.labels) && row.labels.every(label => typeof label === 'string') &&
    ['open', 'archived'].includes(row.state), 'invalid_requirement', '需求字段无效。', 400);
  return { ...row, title: row.title.trim(), labels: [...row.labels] };
}

export class LocalSourceProvider {
  constructor({ store }) { this.store = store; }

  async authenticate() { return { host: 'local', account: 'owner' }; }

  list({ project, query = '', includeArchived = false } = {}) {
    const search = query.trim().toLowerCase();
    return this.store.localRequirements().filter(row =>
      (project === undefined || row.project === project) && (includeArchived || row.state === 'open') &&
      `${row.id} ${row.title} ${row.body} ${row.labels.join(' ')} ${row.acceptance}`.toLowerCase().includes(search)
    ).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  create({ project, title, body = '', priority = 'normal', labels = [], acceptance = '' }) {
    const now = Date.now();
    return this.store.saveLocalRequirement(validate({ id: randomUUID(), project, title, body, priority, labels, acceptance,
      state: 'open', revision: 0, createdAt: now, updatedAt: now }));
  }

  update(id, expectedRevision, patch) {
    const row = this.store.localRequirements().find(item => item.id === id);
    requireValue(row, 'source_missing', '本地需求不存在。', 404);
    requireValue(row.revision === expectedRevision, 'stale_action', '本地需求已变化，请刷新。');
    const fields = Object.fromEntries(editable.filter(key => Object.hasOwn(patch, key)).map(key => [key, patch[key]]));
    return this.store.saveLocalRequirement(validate({ ...row, ...fields, updatedAt: Date.now() }), expectedRevision);
  }

  toSourceItem(row) {
    const body = row.acceptance ? `${row.body}${row.body ? '\n\n' : ''}## 验收标准\n${row.acceptance}` : row.body;
    return { id: row.id, type: 'requirement', version: row.revision, state: row.state, title: row.title, body,
      facts: [{ id: row.id, version: row.revision, actor: 'owner', kind: 'body', text: body }], labels: row.labels };
  }

  async scan(source) {
    return { complete: true, items: this.list({ project: source.project, includeArchived: true }).map(row => this.toSourceItem(row)) };
  }

  async read(source, id, type) {
    if (type !== 'requirement') return undefined;
    const row = this.store.localRequirements().find(item => item.id === id && item.project === source.project);
    return row && this.toSourceItem(row);
  }
}
