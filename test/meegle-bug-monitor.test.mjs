import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { bugContentDigest, MeegleBugMonitor } from '../packages/god-integrations/meegle-bug-monitor.mjs';
import { materialDigest } from '../packages/god-integrations/lark-documents.mjs';

const watch = { meegle: { space: 'space', bugType: 'defect' } };
const unfiltered = { meegle: { ...watch.meegle, excludeCompleted: false, relatedToMe: false } };
const storyDoc = 'https://docs.feishu.cn/docx/prd';
const extraDoc = 'https://docs.feishu.cn/wiki/reference';
const defectFields = [
  { field_key: 'description', field_name: '描述', field_type: 'multi-text' },
  { field_key: 'repro', field_name: '复现步骤', field_type: 'multi-text' },
  { field_key: 'owner', field_name: '负责人', field_type: 'user' },
  { field_key: 'handlers', field_name: '处理人', field_type: 'multi-user' },
  { field_key: 'work_item_status', field_name: '状态', field_type: '_work_item_status', option: [
    { option_id: 'active', option_name: '进行中' }, { option_id: 'closed', option_name: '已关闭' }, { option_id: 'done', label: 'Resolved' },
  ] },
];

function page(ids, total = ids.length) {
  return {
    list: [{ count: total, group_infos: [{ group_id: '1' }] }], session_id: 'session',
    data: { '1': ids.map(id => ({ moql_field_list: [{ key: 'work_item_id', value: { long_value: id } }] })) },
  };
}

function fixture({ fields = defectFields, ids = ['42'], transitions = [], formItems = [] } = {}) {
  const calls = [], docReads = [];
  const state = { status: 'active', timestamp: 1, owner: 'owner-key', repro: '点击登录' };
  const available = () => ({ state_key: state.status, transition: Array.isArray(transitions) ? transitions : transitions[state.status] ?? [] });
  const docs = [
    { url: storyDoc, title: 'PRD', status: 'read', markdown: '# 需求', digest: 'prd-digest', totalLength: 4 },
    { url: extraDoc, status: 'failed', errorCode: 'permission_denied' },
  ];
  function detail(scope, id, type) {
    return {
      work_item_attribute: {
        owned_project: { key: scope.container }, work_item_type: { key: type }, work_item_id: id,
        work_item_name: type === 'defect' ? '登录缺陷' : '主需求', work_item_mod: '状态流',
        work_item_status: { key: state.status }, update_time: state.timestamp, updated_by: { key: state.owner },
      },
      work_item_fields: type === 'defect' ? [
        { key: 'description', value: '登录失败' }, { key: 'repro', value: JSON.stringify({ doc_text: state.repro }) },
      ] : [{ key: 'prd', value: `[PRD](${storyDoc})` }],
    };
  }
  const meegle = {
    close() { calls.push({ operation: 'close' }); },
    async authenticate(scope) { calls.push({ operation: 'authenticate', scope }); },
    async command(scope, args, params) {
      const operation = args.join(' ');
      calls.push({ operation, scope, params });
      if (operation === 'auth status') return { authenticated: true, host: 'PROJECT.FEISHU.CN.' };
      if (operation === 'user me') return { user_key: 'owner-key' };
      if (operation === 'comment add') return { action: 'create', success: true };
      if (operation === 'workflow list-state-transitions') return available();
      if (operation === 'workflow list-state-required') return { form_items: formItems };
      if (operation === 'workflow transition-state') {
        state.status = available().transition.find(t => String(t.id) === params.transition_id).state_key;
        return {};
      }
      assert.fail(`unexpected command ${operation}`);
    },
    async paged(scope, resource, method, params, key) {
      calls.push({ operation: `${resource} ${method}`, scope, params });
      assert.equal(key, 'list');
      if (method === 'meta-fields') return params.work_item_type === 'defect' ? fields : [{ field_key: 'prd', field_name: '需求文档', field_type: 'link' }];
      if (method === 'meta-roles') return [{ role_name: '负责人', role_id: 'lead' }, { role_name: 'QA', role_id: 'qa' }];
      assert.fail(`unexpected paged method ${method}`);
    },
    async business(scope, resource, method, params) {
      calls.push({ operation: `${resource} ${method}`, scope, params });
      if (method === 'query') {
        if (!ids.length) return { list: null, data: {}, session_id: 'empty' };
        if (params.mql) return page(ids.slice(0, 50), ids.length);
        const offset = (params.group_pagination_list[0].page_num - 1) * 50;
        return { list: null, session_id: null, data: page(ids.slice(offset, offset + 50)).data };
      }
      if (method === 'get') return detail(scope, params.work_item_id, scope.types[0]);
      if (method === 'meta-types') return { list: [{ type_key: 'defect', name: '缺陷' }, { type_key: 'custom-story', name: '主需求' }] };
      if (method === 'list-state-transitions') return available();
      assert.fail(`unexpected business method ${method}`);
    },
    async detail(scope, id, type) {
      calls.push({ operation: 'detail', id, type });
      return detail(scope, id, type);
    },
    async requirementLink(scope, id, type) { return `https://${scope.host}/simple/${type}/detail/${id}`; },
  };
  const larkDocuments = {
    async read(context, { signal }) {
      docReads.push({ context, signal });
      const urls = context.documents.flatMap(document => document.links);
      return docs.filter(doc => urls.includes(doc.url));
    },
  };
  const monitor = new MeegleBugMonitor({ meegle, larkDocuments, env: { PATH: '' } });
  return { monitor, meegle, calls, docReads, docs, state };
}

test('poll combines status, person, detected relation and escaped name filters and reads only reference documents', async () => {
  const f = fixture({ fields: [...defectFields, { field_key: 'rel', field_name: '来源工作项', field_type: 'work_item_related_multi_select' }] });
  const signal = new AbortController().signal;
  const result = await f.monitor.poll({
    meegle: { ...watch.meegle, profile: 'local', states: ['active', 'review'], relatedStoryIds: ['101', '102'], query: "a\\b'c%_" },
    referenceDocUrls: [extraDoc, storyDoc],
  }, { signal });
  const query = f.calls.find(call => call.operation === 'workitem query');
  assert.equal(query.params.mql, [
    'SELECT `work_item_id`, `name`, `work_item_status` FROM `space`.`defect` WHERE',
    "(`owner` = '<id:owner-key>' OR array_contains(`handlers`, '<id:owner-key>') OR array_contains(`__role_space_defect_lead`, '<id:owner-key>') OR array_contains(`__QA`, '<id:owner-key>'))",
    "AND `work_item_status` NOT IN ('<id:closed>', '<id:done>') AND `work_item_status` IN ('<id:active>', '<id:review>')",
    "AND any_relation_match(`rel`, x -> x.`work_item_id<target:all>` IN ('101', '102'))",
    "AND `name` LIKE '%a\\\\b''c\\%\\_%' ORDER BY `work_item_id` DESC",
  ].join(' '));
  assert.deepEqual(result.identity, { profile: 'local', host: 'project.feishu.cn', account: 'owner-key' });
  assert.deepEqual(f.calls.slice(0, 2).map(call => call.operation), ['auth status', 'user me']);
  assert.equal(query.scope.cliPath, undefined);
  assert.deepEqual(f.calls.filter(call => call.operation === 'detail'), [
    { operation: 'detail', id: '42', type: 'defect' },
    { operation: 'detail', id: '101', type: 'custom-story' },
    { operation: 'detail', id: '102', type: 'custom-story' },
  ]);
  const [bug] = result.bugs;
  assert.deepEqual({ ...bug, raw: undefined, contentDigest: undefined }, {
    id: '42', type: 'defect', title: '登录缺陷', status: 'active', description: '登录失败',
    descriptions: [{ key: 'description', name: '描述', value: '登录失败' }, { key: 'repro', name: '复现步骤', value: '点击登录' }],
    documents: [], url: 'https://project.feishu.cn/simple/defect/detail/42', raw: undefined, contentDigest: undefined,
  });
  assert.equal(bug.raw.work_item_attribute.work_item_id, '42');
  assert.equal(bug.contentDigest, bugContentDigest(bug));
  assert.equal(f.docReads.length, 1);
  assert.equal(f.docReads[0].signal, signal);
  assert.deepEqual(f.docReads[0].context.documents.map(document => document.links), [[storyDoc], [storyDoc], [extraDoc, storyDoc]]);
  assert.deepEqual(result.referenceDocs, f.docs);
  assert.equal(result.materialDigest, materialDigest(f.docs));
  assert.equal(f.calls.some(call => /comment add|transition-state/.test(call.operation)), false);
  f.monitor.close();
  assert.equal(f.calls.at(-1).operation, 'close');
});

test('relation filter uses explicit field, a matching field name or the parent relation in that order', async () => {
  const namedField = { field_key: 'by_name', field_name: '所属需求', field_type: 'text' };
  for (const [relationField, fields, expected] of [
    ['manual_relation', [namedField], '`manual_relation`'], ['', [namedField], '`by_name`'], ['', [], "relation_field_chain('__父工作项')"],
  ]) {
    const f = fixture({ fields, ids: [] });
    const result = await f.monitor.poll({ meegle: {
      ...unfiltered.meegle, host: 'meegle.com', account: 'given-user', cliPath: '/provided/meegle',
      relatedStoryIds: ['101'], storyType: 'explicit-story', relationField, query: '1234567890123456789',
    } });
    const query = f.calls.find(call => call.operation === 'workitem query');
    assert.equal(query.params.mql, 'SELECT `work_item_id`, `name`, `work_item_status` FROM `space`.`defect` WHERE '
      + `any_relation_match(${expected}, x -> x.\`work_item_id<target:all>\` IN ('101')) AND \`work_item_id\` = 1234567890123456789 ORDER BY \`work_item_id\` DESC`);
    assert.equal(query.scope.cliPath, '/provided/meegle');
    assert.equal(f.calls.some(call => ['auth status', 'user me', 'workitem meta-types'].includes(call.operation)), false);
    assert.equal(f.calls.filter(call => call.operation === 'workitem meta-fields' && call.params.work_item_type === 'defect').length, relationField ? 0 : 1);
    assert.deepEqual(f.calls.find(call => call.operation === 'detail'), { operation: 'detail', id: '101', type: 'explicit-story' });
    assert.deepEqual(result.bugs, []);
  }
});

test('session pagination preserves order and int64 IDs and respects both the page and 200 Bug limits', async () => {
  const ids = Array.from({ length: 201 }, (_, n) => String(9000000000000000000n - BigInt(n)));
  for (const [maxPages, expectedPages] of [[2, 2], [undefined, 4]]) {
    const f = fixture({ ids });
    const result = await f.monitor.poll({ meegle: { ...unfiltered.meegle, maxPages } });
    const [first, ...rest] = f.calls.filter(call => call.operation === 'workitem query').map(call => call.params);
    assert.equal(first.mql, 'SELECT `work_item_id`, `name`, `work_item_status` FROM `space`.`defect` ORDER BY `work_item_id` DESC');
    assert.deepEqual(rest, Array.from({ length: expectedPages - 1 }, (_, n) => ({
      project_key: 'space', session_id: 'session', group_pagination_list: [{ group_id: '1', page_num: n + 2 }],
    })));
    assert.deepEqual(result.bugs.map(bug => bug.id), ids.slice(0, expectedPages * 50));
    assert.equal(f.calls.filter(call => call.operation === 'detail').length, expectedPages * 50);
  }
});

test('content digest is stable across status, assignee, timestamps and field keys, but changes with field content', async () => {
  const f = fixture();
  const first = (await f.monitor.poll(unfiltered)).bugs[0];
  Object.assign(f.state, { status: 'closed', timestamp: 2, owner: 'someone-else' });
  const second = (await f.monitor.poll(unfiltered)).bugs[0];
  assert.notEqual(second.status, first.status);
  assert.notDeepEqual(second.raw, first.raw);
  assert.equal(second.contentDigest, first.contentDigest);
  const projection = { title: first.title, description: first.description, descriptions: first.descriptions.map(({ name, value }) => ({ name, value })) };
  assert.equal(first.contentDigest, createHash('sha256').update(JSON.stringify(projection)).digest('hex'));
  assert.equal(bugContentDigest({ ...projection, descriptions: projection.descriptions.map(row => ({ ...row, key: 'different' })) }), first.contentDigest);
  assert.equal(bugContentDigest({ title: 't', description: 'd', descriptions: null }), bugContentDigest({ title: 't', description: 'd' }));
  f.state.repro = '点击另一处';
  assert.notEqual((await f.monitor.poll(unfiltered)).bugs[0].contentDigest, first.contentDigest);
});

test('writeback preview is read-only and confirmation sends only the selected comment and transition', async () => {
  const transitions = [{ id: '9000000000000000001', state_key: 'closed', state_name: '已关闭' }, { id: 2, state_key: 'review', state_name: '待复核' }];
  const f = fixture({ transitions });
  const item = '42';
  const preview = await f.monitor.previewWriteback(watch, item, { comment: '已验证', targetState: 'closed' });
  assert.deepEqual(preview, { workItemId: item, comment: '已验证', targetState: 'closed', availableTransitions: transitions, transitionId: transitions[0].id });
  assert.deepEqual(f.calls.map(call => call.operation), ['auth status', 'user me', 'workflow list-state-transitions']);
  assert.deepEqual(f.calls.at(-1).params, { project_key: 'space', work_item_id: item, work_item_type: 'defect', user_key: 'owner-key' });
  const mismatch = await f.monitor.previewWriteback(watch, item, { comment: '不要发送', targetState: 'missing' });
  await assert.rejects(f.monitor.executeWriteback(watch, item, mismatch), { code: 'transition_unavailable' });
  await assert.rejects(f.monitor.executeWriteback(watch, '43', preview), { code: 'invalid_work_item_id' });
  const writes = () => f.calls.filter(call => ['comment add', 'workflow transition-state'].includes(call.operation)).map(({ operation, params }) => ({ operation, params }));
  assert.deepEqual(writes(), []);
  await f.monitor.executeWriteback(watch, item, preview);
  assert.deepEqual(writes(), [
    { operation: 'comment add', params: { project_key: 'space', work_item_id: item, action: 'create', content: '已验证' } },
    { operation: 'workflow transition-state', params: { project_key: 'space', work_item_id: item, transition_id: transitions[0].id } },
  ]);
  const readCount = f.calls.length;
  const commentOnly = await f.monitor.previewWriteback(watch, item, { comment: '仅评论' });
  assert.equal(f.calls.length, readCount);
  await f.monitor.executeWriteback(watch, item, commentOnly);
  const transitionOnly = await f.monitor.previewWriteback(watch, item, { targetState: '待复核' });
  await f.monitor.executeWriteback(watch, item, transitionOnly);
  assert.deepEqual(writes().slice(2).map(write => write.operation), ['comment add', 'workflow transition-state']);
  assert.equal(writes().at(-1).params.transition_id, '2');
});

const resolved = { id: 1, state_key: 'resolved', state_name: '已修复' };
const closed = { id: '9000000000000000001', state_key: 'state_closed', state_name: 'CLOSED' };

test('closeResolvedBug posts the comment, checks required fields and prefers a direct close', async () => {
  const { monitor, calls } = fixture({ transitions: [resolved, closed], formItems: [{ name: '关闭原因', finished: true }] });
  assert.deepEqual(await monitor.closeResolvedBug(watch, 42, { comment: '已核实' }), {
    workItemId: '42', commentAdded: true,
    steps: [{ transitionId: closed.id, stateKey: closed.state_key, stateName: closed.state_name }],
    finalState: closed.state_key, finalStateName: closed.state_name,
  });
  assert.deepEqual(calls.map(call => call.operation), ['auth status', 'user me', 'authenticate', 'comment add',
    'workflow list-state-transitions', 'workflow list-state-required', 'workflow transition-state']);
  const params = { project_key: 'space', work_item_id: '42' };
  const typed = { ...params, work_item_type: 'defect' };
  assert.deepEqual(calls.slice(3).map(call => call.params), [
    { ...params, action: 'create', content: '已核实' }, { ...typed, user_key: 'owner-key' },
    { ...typed, state_key: closed.state_key }, { ...params, transition_id: closed.id },
  ]);
});

test('closeResolvedBug resolves before closing when the direct transition is unavailable', async () => {
  for (const targetState of [null, 'CLOSED']) {
    const { monitor, state } = fixture({ transitions: { open: [resolved], resolved: [closed] } });
    state.status = 'open';
    const result = await monitor.closeResolvedBug(watch, '42', { targetState });
    assert.equal(result.commentAdded, false);
    assert.deepEqual(result.steps.map(step => step.transitionId), ['1', closed.id]);
    assert.equal(result.finalStateName, 'CLOSED');
    assert.equal(state.status, closed.state_key);
  }
});

test('closeResolvedBug stops at resolved if no close is offered and blocks when no first step matches', async () => {
  const { monitor, calls } = fixture({ transitions: { active: [resolved] } });
  const result = await monitor.closeResolvedBug(watch, '42');
  assert.equal(result.steps.length, 1);
  assert.equal(result.finalState, 'resolved');
  await assert.rejects(monitor.closeResolvedBug(watch, '42'), { code: 'transition_unavailable' });
  assert.equal(calls.filter(call => call.operation === 'workflow transition-state').length, 1);
});

test('closeResolvedBug blocks on unfinished required fields before sending a transition', async () => {
  const { monitor, calls } = fixture({ transitions: [closed], formItems: [
    { name: '关闭原因', finished: false }, { key: 'review', finished: false }, { name: '备注', finished: true },
  ] });
  await assert.rejects(monitor.closeResolvedBug(watch, '42'), {
    code: 'missing_required_fields', message: 'Meegle 流转到 CLOSED 缺少必填字段：关闭原因, review',
  });
  assert.equal(calls.some(call => call.operation === 'workflow transition-state'), false);
});
