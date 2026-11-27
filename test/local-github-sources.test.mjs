import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { sourceObjectKey } from '../packages/god-core/ownership.mjs';
import { GitHubCatalog } from '../packages/god-integrations/github-catalog.mjs';
import { RequirementSources } from '../packages/god-integrations/sources.mjs';
import { LocalSourceProvider } from '../src/sources/local.mjs';

function localFixture() {
  const rows = new Map();
  const writes = [];
  const store = {
    localRequirements: () => [...rows.values()],
    saveLocalRequirement(row, expected) {
      writes.push({ id: row.id, expected });
      assert.equal(rows.get(row.id)?.revision, expected);
      const saved = { ...row, revision: expected === undefined ? 0 : expected + 1 };
      rows.set(saved.id, saved);
      return saved;
    }
  };
  return { store, provider: new LocalSourceProvider({ store }), writes };
}

test('Local requirements enforce validation and optimistic updates without changing ownership', t => {
  const { provider, writes } = localFixture();
  let now = 100;
  t.mock.method(Date, 'now', () => now++);
  const create = data => provider.create({ project: 'alpha', title: ' Title ', ...data });
  assert.throws(() => create({ title: '  ' }), { code: 'invalid_requirement', status: 400 });
  assert.throws(() => create({ title: '界'.repeat(201) }), { code: 'invalid_requirement' });
  assert.throws(() => create({ body: '界'.repeat(40000) }), { code: 'invalid_requirement', status: 413 });
  const first = create({ body: 'Body', acceptance: 'Pass check' });
  const second = create({ title: 'Second' });
  const other = create({ project: 'beta' });
  assert.match(first.id, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/);
  assert.equal(first.title, 'Title');
  assert.equal(first.priority, 'normal');
  assert.deepEqual(provider.list({ project: 'alpha' }).map(row => row.id), [second.id, first.id]);
  const updated = provider.update(first.id, first.revision, { project: 'beta', title: 'Updated', body: 'Modified', labels: ['Design'], priority: 'high', acceptance: 'New check' });
  assert.equal(writes.at(-1).expected, 0);
  assert.deepEqual([updated.revision, updated.project, updated.title, updated.body, updated.priority, updated.labels, updated.acceptance],
    [1, 'alpha', 'Updated', 'Modified', 'high', ['Design'], 'New check']);
  assert.deepEqual(provider.list({ project: 'alpha', query: 'deSIGN' }).map(row => row.id), [first.id]);
  assert.deepEqual(provider.list({ project: 'alpha' }).map(row => row.id), [first.id, second.id]);
  assert.throws(() => provider.update(first.id, 0, { title: 'Stale' }), { code: 'stale_action' });
  assert.throws(() => provider.update(first.id, 1, { state: 'closed' }), { code: 'invalid_requirement' });
  assert.throws(() => provider.update('missing', 0, {}), { code: 'source_missing', status: 404 });
  const archived = provider.update(first.id, updated.revision, { state: 'archived' });
  assert.equal(archived.state, 'archived');
  assert.deepEqual(provider.list({ project: 'alpha' }).map(row => row.id), [second.id]);
  assert.deepEqual(provider.list({ includeArchived: true }).map(row => row.id), [first.id, other.id, second.id]);
});

test('Local requirements expose SourceItem, including archived reads, through RequirementSources', async () => {
  const { store, provider } = localFixture();
  const source = { id: 'local-alpha', provider: 'local', host: 'local', account: 'owner', project: 'alpha', container: 'alpha', types: ['requirement'] };
  const row = provider.create({ project: 'alpha', title: 'Build', body: 'Implementation details', acceptance: 'Acceptance criteria', labels: ['design'] });
  provider.create({ project: 'beta', title: 'Other' });
  const archived = provider.update(row.id, row.revision, { state: 'archived' });
  const body = 'Implementation details\n\n## 验收标准\nAcceptance criteria';
  const item = { id: row.id, type: 'requirement', version: 1, state: 'archived', title: 'Build', body,
    facts: [{ id: row.id, version: 1, actor: 'owner', kind: 'body', text: body }], labels: ['design'] };
  assert.deepEqual(await provider.authenticate(source), { host: 'local', account: 'owner' });
  assert.deepEqual(provider.toSourceItem(archived), item);
  assert.deepEqual(await provider.scan(source), { complete: true, items: [item] });
  assert.deepEqual(await provider.read(source, row.id, 'requirement'), item);
  assert.equal(await provider.read({ ...source, project: 'beta' }, row.id, 'requirement'), undefined);
  assert.equal(await provider.read(source, row.id, 'issue'), undefined);
  const binding = { id: source.id, config: source, bindingRevision: 0, authGeneration: 0 };
  const sources = new RequirementSources({ store: { ...store, sourceBinding: () => binding }, workitems: { providers: { local: provider } } });
  assert.deepEqual((await sources.read(source.id, row.id, 'requirement')).fact, item);
  assert.equal((await sources.list(source.id, 'Build'))[0].sourceKey, sourceObjectKey(source, item));
});

const githubSource = { id: 'github-alpha', provider: 'github', enabled: true, host: 'github.com', account: 'account-node', profile: 'author', cliPath: '/usr/bin/gh',
  container: 'Owner/Repo', types: ['issue', 'pr'], project: 'alpha', agent: 'codex', mode: 'inspect', initialSync: 'baseline', trustedActors: ['account-node'],
  filters: { states: ['open'] }, pollIntervalSeconds: 60, maxPages: 2, maxItems: 200 };

test('GitHub catalog lists configured sources, filters issues and PRs and previews active delivery identity', async t => {
  const config = { projects: { alpha: '/projects/alpha' }, sources: [githubSource,
    { ...githubSource, id: 'github-issues', types: ['issue'], enabled: false }, { id: 'other', provider: 'meegle' }] };
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE wb_deliveries (id TEXT PRIMARY KEY, revision INTEGER, data TEXT)');
  const items = [
    { id: '1', type: 'issue', title: 'Repair timeout', body: 'Issue body', state: 'open', version: 100, facts: [] },
    { id: '2', type: 'pr', title: 'Fix timeout', body: 'PR details', state: 'closed', version: 200, facts: [] },
    { id: '3', type: 'pr', title: 'Refine docs', body: '', state: 'open', version: 300, facts: [] }
  ];
  const sourceKey = sourceObjectKey(githubSource, items[1]);
  const insert = db.prepare('INSERT INTO wb_deliveries VALUES (?, 0, ?)');
  insert.run('active-delivery', JSON.stringify({ sourceKey, active: true }));
  insert.run('finished-delivery', JSON.stringify({ sourceKey: sourceObjectKey(githubSource, items[0]), active: false }));
  const scanned = [];
  const provider = {
    async scan(source) { scanned.push(source); return { complete: true, items }; },
    async read(source, id, type) {
      assert.equal(source.container, githubSource.container);
      return items.find(item => item.id === id && item.type === type);
    }
  };
  const catalog = new GitHubCatalog({ config, store: { db }, provider });
  assert.deepEqual(catalog.listSources().map(source => [source.id, source.enabled]), [['github-alpha', true], ['github-issues', false]]);
  assert.deepEqual((await catalog.list({ sourceId: githubSource.id, query: ' TIMEOUT ' })).map(item => item.id), ['1', '2']);
  assert.deepEqual((await catalog.list({ sourceId: githubSource.id, query: 'details', type: 'pr' })).map(item => item.id), ['2']);
  assert.deepEqual(scanned.map(source => source.types), [['issue', 'pr'], ['pr']]);
  assert.deepEqual(await catalog.list({ sourceId: 'github-issues', type: 'pr' }), []);
  assert.equal(scanned.length, 2);
  assert.deepEqual(await catalog.preview(githubSource.id, 2, 'pr'), { projectId: 'alpha', sourceId: githubSource.id,
    objectId: '2', type: 'pr', sourceKey, requirement: items[1], existingDeliveryId: 'active-delivery' });
  assert.equal((await catalog.preview(githubSource.id, '1', 'issue')).existingDeliveryId, null);
  await assert.rejects(catalog.preview(githubSource.id, '54', 'pr'), { code: 'source_missing', status: 404 });
  await assert.rejects(catalog.preview('github-issues', '2', 'pr'), { code: 'invalid_source_type' });
  await assert.rejects(catalog.list({ sourceId: 'other' }), { code: 'source_missing' });
  await assert.rejects(catalog.list({ sourceId: githubSource.id, type: 'merge' }), { code: 'invalid_query' });
});
