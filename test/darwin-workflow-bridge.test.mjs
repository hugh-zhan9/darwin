import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { PiMcp } from '../src/agents/pi-mcp.mjs';
import { validateTask } from '../src/scheduler.mjs';
import { createDarwinTools, createWorkbenchClient, expandSkillPrompt, formatRoomMessage, formatRoomStatus, formatSkillsForDisplay, formatSkillsSystemPrompt, isRoomFailureMessage, loadDarwinSkills,
  mentionsRoomUser, openDarwinMcp } from '../src/darwin-workflow-bridge.mjs';

function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'darwin-workflow-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function skill(directory, name, contents, folder = '.darwin') {
  const target = join(directory, folder, 'skills', name);
  mkdirSync(target, { recursive: true });
  const path = join(target, 'SKILL.md');
  writeFileSync(path, contents);
  return path;
}

const tool = (name, dependencies = {}) => createDarwinTools({ cwd: '/repo', projectId: 'project', ...dependencies })
  .find(candidate => candidate.name === `darwin_${name}`);

test('loads user and project skills by name and formats their real paths', t => {
  const root = temp(t), homeDir = join(root, 'home'), cwd = join(root, 'repo');
  skill(homeDir, 'user-ops', '---\nname: ops\ndescription: user default\n---\nuser body\n');
  const plainPath = skill(homeDir, 'plain', '\n  First nonempty line\nFull instructions\n');
  const projectPath = skill(cwd, 'project-ops', '---\r\nname: ops\r\ndescription: >-\r\n  Project operations\r\n  and checks.\r\n---\r\nproject body\r\n');
  const skills = loadDarwinSkills({ cwd, homeDir });
  assert.deepEqual(skills, [
    { name: 'plain', description: 'First nonempty line', path: plainPath, body: '\n  First nonempty line\nFull instructions\n', scope: 'user' },
    { name: 'ops', description: 'Project operations and checks.', path: projectPath, body: 'project body\r\n', scope: 'project' },
  ]);
  const prompt = formatSkillsSystemPrompt(skills);
  assert.ok(prompt.includes(`ops: Project operations and checks. (${projectPath})`));
  assert.ok(prompt.includes(plainPath));
  assert.doesNotMatch(prompt, /user default/);
  assert.equal(formatSkillsSystemPrompt([]), '');
});

test('formats a grouped skill list without paths or model instructions', () => {
  const skills = [
    { name: 'lint', description: '运行检查', scope: 'user', path: '/Users/example/.darwin/skills/lint/SKILL.md' },
    { name: 'build', description: `构建\n  ${'🙂'.repeat(48)}`, scope: 'project', path: '/Users/example/repo/.darwin/skills/build/SKILL.md' },
  ];
  assert.equal(formatSkillsForDisplay(skills, '  '), [
    '已加载技能（共 2 个）· 直接输入 /<技能名> <要求> 调用，/skills <名称> 查看详情', '',
    '### 项目技能', `- build — 构建 ${'🙂'.repeat(44)}…`, '', '### 用户技能', '- lint — 运行检查',
  ].join('\n'));
  assert.equal(formatSkillsForDisplay([], 'build'), '当前未发现可用技能（可放在 ~/.agents/skills 或 ~/.darwin/skills）。');
});

test('prioritizes case-insensitive skill details and otherwise filters names and descriptions', () => {
  const path = '/Users/example/repo/.darwin/skills/build/SKILL.md';
  const description = `Project checks\n${'简介'.repeat(30)}`;
  const preview = '🙂'.repeat(600);
  const skills = [
    { name: 'build-tools', description: 'Tooling', scope: 'user' },
    { name: 'build', description, scope: 'project', path, body: preview + '正文末尾' },
  ];
  assert.equal(formatSkillsForDisplay(skills, '  BUILD '), [
    '## 技能：build', '', '来源：项目技能', `路径：${path}`, '调用：/build <你的要求>（重名时可用 /skill build <你的要求>）', '', `简介：${description}`, '', '### 正文预览', preview,
  ].join('\n'));
  assert.match(formatSkillsForDisplay(skills, 'TOOLS'), /共 1 个[\s\S]*### 用户技能\n- build-tools — Tooling$/);
  const filtered = formatSkillsForDisplay(skills, 'CHECKS');
  assert.match(filtered, /共 1 个[\s\S]*### 项目技能\n- build — Project checks/);
  assert.doesNotMatch(filtered, /用户技能|build-tools|SKILL\.md/);
  assert.equal(formatSkillsForDisplay(skills, '  unknown  '), '未找到匹配「unknown」的技能。');
});

test('expands direct /<skill> and explicit /skill <name> invocations while skipping reserved commands', () => {
  const skills = [{ name: 'clarify', path: '/tmp/clarify/SKILL.md', body: 'Ask focused questions.' }];
  const direct = expandSkillPrompt(skills, '/clarify 梳理一下需求', new Set(['/help']));
  assert.equal(direct.skill.name, 'clarify');
  assert.match(direct.prompt, /<skill name="clarify" path="\/tmp\/clarify\/SKILL\.md">\nAsk focused questions\.\n<\/skill>/);
  assert.match(direct.prompt, /用户请求：梳理一下需求/);
  const explicit = expandSkillPrompt(skills, '/skill clarify 检查边界', new Set(['/clarify']));
  assert.equal(explicit.skill.name, 'clarify');
  assert.match(explicit.prompt, /用户请求：检查边界/);
  assert.equal(expandSkillPrompt(skills, '/help something', new Set(['/help'])), null);
  assert.equal(expandSkillPrompt(skills, '/unknown something', new Set(['/help'])), null);
});

test('loads .agents and .darwin skills with project and .darwin precedence, and tolerates malformed YAML', t => {
  const root = temp(t), homeDir = join(root, 'home'), cwd = join(root, 'repo');
  const sharedPath = skill(homeDir, 'shared', '---\nname: shared\ndescription: from user .agents\n---\nbody\n', '.agents');
  skill(homeDir, 'override-user', '---\nname: ops\ndescription: user .agents\n---\nbody\n', '.agents');
  const darwinUserPath = skill(homeDir, 'override-user', '---\nname: ops\ndescription: user .darwin\n---\nbody\n', '.darwin');
  const projectAgentsPath = skill(cwd, 'proj-only', '---\nname: proj\ndescription: project .agents\n---\nbody\n', '.agents');
  const brokenPath = skill(cwd, 'broken', '---\nname: [unterminated\n---\nFallback description\n', '.agents');
  const skills = loadDarwinSkills({ cwd, homeDir });
  assert.deepEqual(skills.map(({ name, description, path, scope }) => ({ name, description, path, scope })), [
    { name: 'ops', description: 'user .darwin', path: darwinUserPath, scope: 'user' },
    { name: 'shared', description: 'from user .agents', path: sharedPath, scope: 'user' },
    { name: 'broken', description: 'Fallback description', path: brokenPath, scope: 'project' },
    { name: 'proj', description: 'project .agents', path: projectAgentsPath, scope: 'project' },
  ]);
  const projectDarwinPath = skill(cwd, 'proj-override', '---\nname: proj\ndescription: project .darwin\n---\nbody\n', '.darwin');
  const overridden = loadDarwinSkills({ cwd, homeDir }).find(s => s.name === 'proj');
  assert.equal(overridden.path, projectDarwinPath);
  assert.equal(overridden.description, 'project .darwin');
});

test('missing skill directories are empty and oversized UTF-8 skills are bounded in bytes', t => {
  const root = temp(t), homeDir = join(root, 'home'), cwd = join(root, 'repo');
  assert.deepEqual(loadDarwinSkills({ cwd, homeDir }), []);
  skill(cwd, 'large', `Description\n${'界'.repeat(9000)}`);
  const [large] = loadDarwinSkills({ cwd, homeDir });
  assert.equal(large.description, 'Description');
  assert.ok(Buffer.byteLength(large.body) <= 16 * 1024);
  assert.ok(Buffer.byteLength(large.body) > 16 * 1024 - 3);
  assert.doesNotMatch(large.body, /\uFFFD/);
});

test('MCP is a no-op when unconfigured and warns once on connection failure', async t => {
  const warning = t.mock.method(console, 'warn', () => {});
  const empty = await openDarwinMcp({ mcpServers: {} });
  assert.deepEqual(empty.tools, []);
  assert.deepEqual(empty.serverNames, []);
  await empty.close();
  assert.equal(warning.mock.callCount(), 0);

  const error = new Error('connection refused');
  t.mock.method(PiMcp.prototype, 'open', async () => { throw error; });
  const failed = await openDarwinMcp({ mcpServers: { local: { type: 'http', url: 'http://127.0.0.1:42' } } });
  assert.deepEqual(failed.tools, []);
  assert.deepEqual(failed.serverNames, ['local']);
  assert.equal(failed.error, error);
  assert.equal(warning.mock.callCount(), 1);
  await failed.close();
});

test('MCP adapts schemas and calls, defaulting to configured server wildcards', async t => {
  const inputSchema = { type: 'object', properties: { q: { type: 'string' } } };
  const name = 'mcp__local__search';
  const allowLists = [];
  t.mock.method(PiMcp.prototype, 'open', async function () {
    allowLists.push(this.tools);
    this.definitions = [{ name, description: 'Search', inputSchema }];
  });
  const signal = new AbortController().signal;
  const call = t.mock.method(PiMcp.prototype, 'call', async () => ({ content: [{ type: 'text', text: 'found' }] }));
  const close = t.mock.method(PiMcp.prototype, 'close', async () => {});
  const mcpServers = { local: { type: 'http', url: 'http://127.0.0.1:42' } };
  const opened = await openDarwinMcp({ mcpServers });
  const [search] = opened.tools;
  assert.equal(search.name, name);
  assert.equal(search.description, 'Search');
  assert.deepEqual(search.parameters, inputSchema);
  assert.deepEqual((await search.execute('id', { q: 'x' }, signal)).content, [{ type: 'text', text: 'found' }]);
  assert.deepEqual(call.mock.calls[0].arguments, [name, { q: 'x' }, signal]);
  await opened.close();
  await (await openDarwinMcp({ mcpServers, mcpTools: [name] })).close();
  assert.deepEqual(allowLists, [['mcp__local__*'], [name]]);
  assert.equal(close.mock.callCount(), 2);
});

test('Workbench exchanges one bootstrap ticket and reuses its authenticated session', async t => {
  const stateDir = temp(t), origin = 'http://127.0.0.1:3456';
  writeFileSync(join(stateDir, 'workbench.json'), JSON.stringify({ origin, bootstrap: 'bootstrap' }));
  const calls = [];
  const client = createWorkbenchClient(stateDir, { fetchImpl: async (url, options) => {
    const { pathname } = new URL(url);
    calls.push([url, options]);
    if (pathname === '/api/tickets') return Response.json({ url: `${origin}/#ticket=pair-ticket` });
    if (pathname === '/api/pair') return Response.json({ csrf: 'csrf-token' }, {
      headers: { 'Set-Cookie': 'god_workbench=abc; Path=/; HttpOnly; SameSite=Strict' },
    });
    if (pathname === '/api/error') return Response.json({ error: { message: 'stale revision' } }, { status: 409 });
    return Response.json({ pathname });
  } });

  assert.deepEqual(await Promise.all([client.get('/api/deliveries'), client.post('/api/requirements/prepare', { projectId: 'p' })]), [
    { pathname: '/api/deliveries' }, { pathname: '/api/requirements/prepare' },
  ]);
  assert.equal(client.origin, origin);
  assert.deepEqual(calls.map(([url, options]) => [url.slice(origin.length), options.method, options.headers, options.body, options.redirect]), [
    ['/api/tickets', 'POST', { Authorization: 'Bearer bootstrap' }, undefined, 'error'],
    ['/api/pair', 'POST', { Origin: origin, 'Content-Type': 'application/json' }, '{"ticket":"pair-ticket"}', 'error'],
    ['/api/deliveries', 'GET', { Cookie: 'god_workbench=abc' }, undefined, 'error'],
    ['/api/requirements/prepare', 'POST', { Cookie: 'god_workbench=abc', Origin: origin, 'X-God-Csrf': 'csrf-token', 'Content-Type': 'application/json' }, '{"projectId":"p"}', 'error'],
  ]);
  await assert.rejects(client.get('/api/error'), /stale revision/);
  await assert.rejects(client.get('https://example.com/api/leak'), /API 路径无效/);
  assert.equal(calls.length, 5);
});

test('Workbench reports how to start a missing or unreachable daemon', async t => {
  const stateDir = temp(t), offline = /本机 Darwin 工作台未运行，请先执行 `darwin start`/;
  const fetchImpl = t.mock.fn(async () => { throw new TypeError('fetch failed'); });
  const client = createWorkbenchClient(stateDir, { fetchImpl });
  await assert.rejects(client.get('/api/deliveries'), offline);
  assert.equal(fetchImpl.mock.callCount(), 0);
  writeFileSync(join(stateDir, 'workbench.json'), JSON.stringify({ origin: 'http://127.0.0.1:3456', bootstrap: 'bootstrap' }));
  await assert.rejects(client.get('/api/deliveries'), offline);
  assert.equal(fetchImpl.mock.callCount(), 1);
});

test('tea forwards the current repository, question, perspectives and cancellation signal', async t => {
  const runTea = t.mock.fn(async () => ({ markdown: 'Two viewpoints' }));
  const signal = new AbortController().signal;
  const input = { question: 'How?', perspectives: ['maintainer', 'reviewer'] };
  const tea = tool('tea', { runTea });
  assert.deepEqual(tea.parameters.required, ['question']);
  const output = await tea.execute('call', input, signal);
  assert.deepEqual(runTea.mock.calls[0].arguments, [{ cwd: '/repo', projectId: 'project', ...input, signal }]);
  assert.match(output.content[0].text, /Two viewpoints/);
});

test('subagent is opt-in and forwards tasks and external connections with cwd and cancellation', async t => {
  assert.equal(tool('subagent'), undefined);
  const report = { markdown: 'Subagent report', results: [] };
  const runSubagent = t.mock.fn(async () => report);
  const subagent = tool('subagent', { runSubagent });
  const signal = new AbortController().signal;
  const single = { role: 'reviewer', task: 'Inspect tests', mode: 'read', model: 'fixture/chat' };
  const batch = { tasks: [single, { task: 'Update tests', profile: 'codex-sol', reasoningEffort: 'xhigh', serviceTier: 'ultrafast' }] };
  const connect = { action: 'connect', agent: 'codex', sessionId: 'thread-1', message: 'Continue' };
  const { properties } = subagent.parameters;
  assert.ok(properties.action.enum.includes('connect'));
  for (const field of ['agent', 'profile', 'reasoningEffort', 'serviceTier', 'sessionId']) {
    assert.ok(properties[field]);
    assert.deepEqual(properties.tasks.items.properties[field], properties[field]);
  }
  for (const args of [single, batch, connect]) {
    assert.deepEqual(await subagent.execute('call', args, signal), {
      details: report, content: [{ type: 'text', text: report.markdown }],
    });
  }
  assert.deepEqual(runSubagent.mock.calls.map(call => call.arguments), [
    [{ ...single, cwd: '/repo', signal }], [{ ...batch, cwd: '/repo', signal }], [{ ...connect, cwd: '/repo', signal }],
  ]);
});

test('history records and updates project alternatives and forwards Hindsight', async t => {
  const stateDir = temp(t);
  const hindsight = { retain: t.mock.fn(async () => {}) };
  const history = tool('history', { stateDir, hindsight });
  assert.deepEqual((await history.execute('call', { action: 'list' })).details, []);
  const { details: { id } } = await history.execute('call', { action: 'record', topic: 'Queue', alternative: 'Use polling' });
  assert.equal(hindsight.retain.mock.calls[0].arguments[0].projectId, 'project');
  const found = await history.execute('call', { action: 'list', query: 'polling' });
  assert.equal(found.details[0].id, id);
  assert.match(found.content[0].text, /Use polling/);
  const other = tool('history', { stateDir, projectId: 'other' });
  await assert.rejects(other.execute('call', { action: 'adopt', id }), /当前项目找不到/);
  assert.equal((await history.execute('call', { action: 'reopen', id })).details.status, 'reopened');
  assert.equal((await history.execute('call', { action: 'adopt', id, note: 'Now needed' })).details.note, 'Now needed');
});

test('memory recalls and retains in the active project and reports a degraded status', async t => {
  const hindsight = {
    recall: t.mock.fn(async () => [{ text: 'A decision' }]),
    retain: t.mock.fn(async () => ({ success: true })),
    status: t.mock.fn(async () => ({ online: false })),
  };
  const memory = tool('memory', { hindsight });
  const recall = { query: 'decision', tags: ['architecture'], limit: 3 };
  const retain = { title: 'Decision', content: 'Use the existing boundary.', kind: 'note', tags: ['architecture'] };
  assert.deepEqual((await memory.execute('call', { action: 'recall', ...recall })).details, [{ text: 'A decision' }]);
  assert.deepEqual((await memory.execute('call', { action: 'retain', ...retain })).details, { success: true });
  assert.deepEqual(hindsight.recall.mock.calls[0].arguments, [{ projectId: 'project', ...recall }]);
  assert.deepEqual(hindsight.retain.mock.calls[0].arguments, [{ projectId: 'project', ...retain }]);
  assert.match((await memory.execute('call', { action: 'status' })).content[0].text, /离线/);
  assert.match((await tool('memory').execute('call', { action: 'status' })).content[0].text, /未配置/);
  const offline = tool('memory', { hindsight: { recall: async () => { throw new Error('offline'); } } });
  assert.match((await offline.execute('call', { action: 'recall', query: 'x' })).content[0].text, /暂不可用/);
});

test('delivery lists, reads, starts and decides with Workbench API parameters', async t => {
  const row = { id: 'delivery-1', revision: 7, stage: 'design', approvalReady: true };
  const prepared = { snapshotId: 'snapshot', mappingRevision: 2, integrationDigest: 'digest', prepareHash: 'hash' };
  const workbenchClient = {
    origin: 'http://127.0.0.1:3456',
    get: t.mock.fn(async path => path === '/api/deliveries' ? { deliveries: [row] } : row),
    post: t.mock.fn(async path => ({
      '/api/sources/local': { id: 'requirement-1', sourceId: 'local-project' },
      '/api/requirements/prepare': prepared,
      '/api/deliveries': row,
      '/api/deliveries/delivery-1/actions': { ...row, state: 'ready' },
    })[path]),
  };
  const delivery = tool('delivery', { workbenchClient });
  assert.deepEqual((await delivery.execute('call', { action: 'list' })).details, { deliveries: [row] });
  assert.deepEqual((await delivery.execute('call', { action: 'status', deliveryId: row.id })).details, row);
  const brief = { title: 'Local requirement', body: 'Do it', acceptance: 'It works' };
  const started = await delivery.execute('call', { action: 'start', ...brief });
  assert.deepEqual(started.details, { deliveryId: row.id, url: `${workbenchClient.origin}/?delivery=${row.id}` });
  assert.match(started.content[0].text, /delivery-1/);
  const decided = await delivery.execute('call', { action: 'decide', deliveryId: row.id, approve: true, note: 'Proceed' });
  assert.equal(decided.details.state, 'ready');
  assert.deepEqual(workbenchClient.get.mock.calls.map(call => call.arguments), [
    ['/api/deliveries'], ['/api/deliveries/delivery-1'], ['/api/deliveries/delivery-1'],
  ]);
  const input = { projectId: 'project', sourceId: 'local-project', objectId: 'requirement-1', type: 'requirement' };
  const posts = workbenchClient.post.mock.calls.map(call => call.arguments);
  assert.deepEqual(posts.slice(0, 2), [['/api/sources/local', { project: 'project', ...brief }], ['/api/requirements/prepare', input]]);
  assert.deepEqual(posts[2], ['/api/deliveries', { ...input, ...prepared, requestKey: posts[2][1].requestKey }]);
  assert.deepEqual(posts[3], ['/api/deliveries/delivery-1/actions', {
    action: 'decide', expectedRevision: 7, approveImplementation: true, reviseDesign: false, note: 'Proceed', requestKey: posts[3][1].requestKey,
  }]);
  assert.match(posts[2][1].requestKey, /^[0-9a-f-]{36}$/);
  assert.match(posts[3][1].requestKey, /^[0-9a-f-]{36}$/);
});

test('room lists both execution modes without template actions and pages status for each mode', async t => {
  const origin = 'http://127.0.0.1:3456';
  const rows = [
    { id: 'delivery-1', roomId: 'room-1', executionMode: 'room/v1', title: 'Old Room', project: 'project', stage: 'design', state: 'running' },
    { id: 'delivery-2', roomId: 'room-2', executionMode: 'room/v2', title: 'Swarm Room', project: 'project', stage: 'room', state: 'running' },
  ];
  const responses = {
    '/api/deliveries': { deliveries: [{ id: 'single' }, ...rows.map(row => ({ ...row, revision: 7 }))] },
  };
  const get = t.mock.fn(async path => responses[path]);
  const room = tool('room', { workbenchClient: { origin, get } });
  assert.deepEqual((await room.execute('call', { action: 'list' })).details, rows.map(row => ({ ...row, url: `${origin}/?delivery=${row.id}` })));
  assert.deepEqual(room.parameters.properties.action.enum, ['list', 'playbooks', 'status', 'start', 'message']);
  assert.equal('templateId' in room.parameters.properties, false);
  assert.deepEqual(get.mock.calls.map(call => call.arguments), [['/api/deliveries']]);
  for (const [row, route] of [[rows[0], 'room'], [rows[1], 'room2']]) {
    const deliveryPath = `/api/deliveries/${row.id}`;
    const path = `${deliveryPath}/${route}`;
    const summary = { roomId: row.roomId, members: [{ name: 'coordinator' }] };
    const messages = Array.from({ length: 51 }, (_, i) => ({ seq: i + 1, text: `${row.id} message ${i + 1}` }));
    Object.assign(responses, {
      [deliveryPath]: row,
      [path]: summary,
      [`${path}/messages`]: { messages: messages.slice(0, 50), nextCursor: 50 },
      [`${path}/messages?afterSeq=50`]: { messages: messages.slice(50), nextCursor: null },
    });
    get.mock.resetCalls();
    assert.deepEqual((await room.execute('call', { action: 'status', deliveryId: row.id })).details, { room: summary, messages: messages.slice(-50) });
    assert.deepEqual(get.mock.calls.map(call => call.arguments), [
      [deliveryPath], [path], [`${path}/messages`], [`${path}/messages?afterSeq=50`],
    ]);
  }
});

test('room lists playbooks and displays the saved delivery receipt with independent verdicts', async () => {
  const playbooks = [{ id: 'investigate', name: '只读排查', guidance: '检查调用链' }];
  const receipt = {
    repos: [{ filesChanged: 2, insertions: 4, deletions: 1 }, { filesChanged: 1, insertions: 2, deletions: 1 }],
    branches: [{ branch: 'room/dev', removed: true, merged: true }],
    verdicts: [{ role: 'verifier', member: 'qa', body: '需要修改\n补充测试' }, { role: 'worker', member: 'dev', body: 'PASS' }]
  };
  const room = tool('room', { workbenchClient: { async get(path) {
    return {
      '/api/rooms/v2/playbooks': { playbooks },
      '/api/deliveries/d': { executionMode: 'room/v2', receipt },
      '/api/deliveries/d/room2': { state: 'completed' },
      '/api/deliveries/d/room2/messages': { messages: [] },
    }[path];
  } } });
  assert.equal(room.parameters.properties.playbookId.type, 'string');
  const list = await room.execute('call', { action: 'playbooks' });
  assert.deepEqual(list.details, playbooks);
  assert.match(list.content[0].text, /investigate.*只读排查.*检查调用链/);
  const status = await room.execute('call', { action: 'status', deliveryId: 'd' });
  const text = status.content[0].text;
  assert.match(text, /改动 3 文件 \+6\/-2/);
  assert.match(text, /room\/dev.*已合并.*已移除/);
  assert.match(text, /独立验收：1 条.*qa.*需要修改 补充测试/);
  assert.doesNotMatch(text, /PASS/);
});

test('room start posts directly to v2 with the goal and coordinator settings', async t => {
  const origin = 'http://127.0.0.1:3456';
  const started = { deliveryId: 'delivery-2', roomId: 'room-2', state: 'ready' };
  const get = t.mock.fn();
  const post = t.mock.fn(async () => ({ ...started, created: true }));
  const room = tool('room', { workbenchClient: { origin, get, post } });
  const out = await room.execute('call', {
    action: 'start', title: ' Local requirement ', playbookId: 'general', body: ' Do it ', acceptance: ' It works ', backend: 'agy', model: 'agy-model',
  });
  const url = `${origin}/?delivery=${started.deliveryId}`;
  assert.deepEqual(out.details, { ...started, executionMode: 'room/v2', url });
  assert.ok(out.content[0].text.includes(url));
  assert.equal(get.mock.callCount(), 0);
  assert.equal(post.mock.callCount(), 1);
  const [path, { requestKey, ...input }] = post.mock.calls[0].arguments;
  assert.match(requestKey, /^[0-9a-f-]{36}$/);
  assert.deepEqual([path, input], ['/api/rooms/v2/start', {
    projectId: 'project', title: 'Local requirement', goal: 'Do it\n\n验收标准：\nIt works', directory: '/repo',
    playbookId: 'general', coordinatorBackend: 'agy', coordinatorModel: 'agy-model',
  }]);
});

test('room start propagates the server error unchanged', async t => {
  const error = Object.assign(new Error('协调员模型不可用'), { code: 'invalid_model' });
  const get = t.mock.fn();
  const post = t.mock.fn(async () => { throw error; });
  await assert.rejects(tool('room', { workbenchClient: { get, post } }).execute('call', { action: 'start', title: 'Room' }), thrown => thrown === error);
  assert.equal(get.mock.callCount(), 0);
  assert.deepEqual(post.mock.calls.map(call => call.arguments[0]), ['/api/rooms/v2/start']);
});

test('room message rejects blanks, routes Swarm mentions, and reads the legacy revision', async () => {
  const legacy = '/api/deliveries/delivery-1', swarm = '/api/deliveries/delivery-2';
  const legacyReceipt = { messageId: 'message-1', seq: 8, state: 'saved' };
  const swarmReceipt = { id: 'message-2', seq: 9, woken: ['coordinator'], queued: [] };
  const calls = [];
  const workbenchClient = {
    async get(path) {
      calls.push(['GET', path]);
      return { [legacy]: { executionMode: 'room/v1' }, [swarm]: { executionMode: 'room/v2' }, [`${legacy}/room`]: { revision: 7 } }[path];
    },
    async post(path, { requestKey, ...input }) {
      assert.match(requestKey, /^[0-9a-f-]{36}$/);
      calls.push(['POST', path, input]);
      return path.startsWith(swarm) ? swarmReceipt : legacyReceipt;
    },
  };
  const room = tool('room', { workbenchClient });
  const message = (deliveryId, text) => room.execute('call', { action: 'message', deliveryId, text });
  await assert.rejects(message('delivery-2', '  '), /需要 text/);
  assert.deepEqual(calls, []);
  assert.deepEqual((await message('delivery-2', 'Proceed')).details, swarmReceipt);
  assert.deepEqual((await message('delivery-2', '@worker proceed')).details, swarmReceipt);
  assert.deepEqual((await message('delivery-1', 'Proceed')).details, legacyReceipt);
  assert.deepEqual(calls, [
    ['GET', swarm], ['POST', `${swarm}/room2/messages`, { text: 'Proceed', mentions: ['coordinator'] }],
    ['GET', swarm], ['POST', `${swarm}/room2/messages`, { text: '@worker proceed' }],
    ['GET', legacy], ['GET', `${legacy}/room`], ['POST', `${legacy}/room/messages`, { text: 'Proceed', expectedRevision: 7 }],
  ]);
});

test('issues list and view use argv arrays and preserve JSON output', async t => {
  const row = { number: 42, title: 'A report', state: 'OPEN' };
  const runGh = t.mock.fn(async args => JSON.stringify(args[1] === 'list' ? [row] : row));
  const issues = tool('issues', { runGh });
  const query = 'label:bug; $(ignored)', repo = 'owner/repo';
  const signal = new AbortController().signal;
  assert.deepEqual((await issues.execute('call', { action: 'list', repo, query, state: 'all' }, signal)).details, [row]);
  assert.deepEqual((await issues.execute('call', { action: 'view', number: 42 })).details, row);
  assert.deepEqual(runGh.mock.calls[0].arguments, [
    ['issue', 'list', '--json', 'number,title,state,labels,url,updatedAt', '--repo', repo, '--search', query, '--state', 'all'],
    { cwd: '/repo', signal },
  ]);
  assert.deepEqual(runGh.mock.calls[1].arguments[0], ['issue', 'view', '42', '--json', 'number,title,body,comments,labels,state,url']);
});

test('watch tasks are valid scheduler modules, use the configured directory and require explicit overwrite', async t => {
  const cwd = temp(t), tasksDir = join(cwd, 'automation');
  const config = { tasksDir, projects: { project: { cwd } } };
  const issues = tool('issues', { cwd, config });
  const params = { action: 'watch_task', repo: 'Owner/Repo', schedule: '5 9 * * 1-5', query: 'label:"quick fix"\nready' };
  const created = await issues.execute('call', params);
  const path = join(tasksDir, 'issue-watch-owner-repo.mjs');
  assert.deepEqual(created.details, { path, id: 'issue-watch-owner-repo', written: true });
  assert.match(created.content[0].text, /自动化.*重新加载/);
  const { default: definition } = await import(pathToFileURL(path));
  const task = validateTask(definition, config);
  assert.equal(task.project, 'project');
  assert.equal(task.schedule, params.schedule);
  assert.ok(task.prompt().includes(params.query));

  const original = readFileSync(path, 'utf8');
  const changed = { ...params, schedule: '0 6 * * *' };
  assert.equal((await issues.execute('call', changed)).details.written, false);
  assert.equal(readFileSync(path, 'utf8'), original);
  assert.equal((await issues.execute('call', { ...changed, overwrite: true })).details.written, true);
  assert.match(readFileSync(path, 'utf8'), /0 6 \* \* \*/);
  await assert.rejects(issues.execute('call', { ...params, schedule: 'invalid' }), /cron/);
});

test('room formatters produce readable text instead of raw JSON and classify failure/user notices', async () => {
  const errMsg = { seq: 2, senderKind: 'system', senderName: 'system', kind: 'notice', mentions: ['user'], body: '成员 coordinator 启动失败：AGY 执行连接失败' };
  const memberMsg = { seq: 3, senderKind: 'member', senderName: 'coordinator', kind: 'chat', mentions: ['worker-a'], body: '请检查 runner.mjs' };
  assert.equal(isRoomFailureMessage(errMsg), true);
  assert.equal(mentionsRoomUser(errMsg), true);
  assert.equal(isRoomFailureMessage(memberMsg), false);
  assert.equal(mentionsRoomUser(memberMsg), false);
  assert.equal(formatRoomMessage(errMsg), '⚠ #2 [系统 · 系统通知 → @你] 成员 coordinator 启动失败：AGY 执行连接失败');
  assert.equal(formatRoomMessage(memberMsg), '#3 [coordinator → @worker-a]\n请检查 runner.mjs');
  const memberNotice = { seq: 4, senderKind: 'member', senderName: 'coordinator', kind: 'notice', mentions: [], body: '已完成核验 1/2' };
  assert.equal(
    formatRoomMessage(memberNotice, [{ name: 'coordinator', backend: 'agy', model: 'gemini-4-neon-high' }]),
    '#4 [coordinator (AGY · gemini-4-neon-high) · 进展同步]\n已完成核验 1/2',
  );
  const statusText = formatRoomStatus({
    title: '协作排查', state: 'active',
    members: [{ name: 'coordinator', backend: 'agy', model: 'default', state: 'working', activity: { label: '正在思考分析' } },
      { name: 'dev', state: 'idle', activity: { label: '正在编辑文件' } }],
  }, [errMsg, memberMsg, memberNotice], { url: 'http://127.0.0.1:55644/?delivery=d1', deliveryId: 'd1' });
  assert.match(statusText, /### 小黑屋：协作排查（进行中）/);
  assert.match(statusText, /成员：coordinator \[agy · working · 正在思考分析\]、dev \[idle\]/);
  assert.match(statusText, /#4 \[coordinator \(AGY\) · 进展同步\]/);
  assert.doesNotMatch(statusText, /default/);
  assert.match(statusText, /darwin ui --delivery d1/);
  assert.doesNotMatch(statusText, /"senderKind"/);

  const defaultRoom = tool('room', {
    getDefaultRoomId: () => 'd-session',
    workbenchClient: {
      origin: 'http://127.0.0.1:55644',
      async get(path) {
        if (path === '/api/deliveries') return { deliveries: [{ id: 'd-session', roomId: 'd-session', executionMode: 'room/v2', title: '本会话房间', project: 'p', stage: 'room', state: 'running' }] };
        if (path === '/api/deliveries/d-session') return { id: 'd-session', executionMode: 'room/v2' };
        if (path === '/api/deliveries/d-session/room2') return { title: '本会话房间', state: 'active', members: [] };
        return { messages: [], nextCursor: null };
      },
    },
  });
  const listed = await defaultRoom.execute('call', { action: 'list' });
  assert.match(listed.content[0].text, /^共 1 个小黑屋：/);
  const statusWithoutId = await defaultRoom.execute('call', { action: 'status' });
  assert.match(statusWithoutId.content[0].text, /本会话房间/);
});

test('session-scoped room isolation restricts darwin_room and darwin_delivery to allowed rooms with zero leaks', async () => {
  const allowed = new Set();
  const requests = [];
  const fakeClient = {
    origin: 'http://127.0.0.1:55644',
    async get(path) {
      requests.push(`GET ${path}`);
      if (path === '/api/deliveries') {
        return {
          deliveries: [
            { id: 'room-a', roomId: 'room-a', executionMode: 'room/v2', title: '本会话房 A', project: 'p1', stage: 'room', state: 'active' },
            { id: 'room-b', roomId: 'room-b', executionMode: 'room/v1', title: '同项目房 B', project: 'p1', stage: 'room', state: 'running' },
            { id: 'room-c', roomId: 'room-c', executionMode: 'room/v2', title: '跨项目房 C', project: 'p2', stage: 'room', state: 'active' },
            { id: 'del-d', executionMode: 'standard', title: '普通交付 D', project: 'p1', stage: 'plan', state: 'running' },
          ],
        };
      }
      if (path === '/api/deliveries/room-a') return { id: 'room-a', executionMode: 'room/v2', title: '本会话房 A', state: 'active' };
      if (path === '/api/deliveries/room-a/room2') return { title: '本会话房 A', state: 'active', members: [] };
      if (path === '/api/deliveries/room-a/room2/messages') return { messages: [], nextCursor: null };
      if (path === '/api/deliveries/room-b') return { id: 'room-b', executionMode: 'room/v1', title: '同项目房 B', state: 'running' };
      if (path === '/api/deliveries/del-d') return { id: 'del-d', executionMode: 'standard', title: '普通交付 D', state: 'running' };
      if (path === '/api/deliveries/room-new') return { id: 'room-new', executionMode: 'room/v2', title: '新房', state: 'active' };
      if (path === '/api/deliveries/room-new/room2') return { title: '新房', state: 'active', members: [] };
      if (path === '/api/deliveries/room-new/room2/messages') return { messages: [], nextCursor: null };
      throw new Error(`unexpected GET ${path}`);
    },
    async post(path) {
      requests.push(`POST ${path}`);
      if (path === '/api/rooms/v2/start') return { deliveryId: 'room-new', roomId: 'room-new', state: 'active' };
      throw new Error(`unexpected POST ${path}`);
    },
  };
  const tools = createDarwinTools({
    cwd: '/tmp', projectId: 'p1', workbenchClient: fakeClient,
    getDefaultRoomId: () => [...allowed].at(-1),
    getAllowedRoomIds: () => allowed,
    onRoomStarted: info => allowed.add(info.deliveryId),
  });
  const roomTool = tools.find(t => t.name === 'darwin_room');
  const deliveryTool = tools.find(t => t.name === 'darwin_delivery');

  // Empty session: list & status make zero HTTP requests.
  const emptyList = await roomTool.execute('c', { action: 'list' });
  assert.deepEqual(emptyList.details, []);
  assert.match(emptyList.content[0].text, /当前会话暂无关联的小黑屋/);
  await assert.rejects(() => roomTool.execute('c', { action: 'status' }), /尚未关联小黑屋/);
  await assert.rejects(() => roomTool.execute('c', { action: 'status', deliveryId: 'room-b' }), /未关联该小黑屋/);
  await assert.rejects(() => roomTool.execute('c', { action: 'message', deliveryId: 'room-c', text: 'hi' }), /未关联该小黑屋/);
  assert.equal(requests.length, 0, 'blocked room queries must not hit workbench');

  // Associate room-a: only room-a is visible; room-b and room-c are blocked across both tools.
  allowed.add('room-a');
  const scopedList = await roomTool.execute('c', { action: 'list' });
  assert.deepEqual(scopedList.details.map(r => r.id), ['room-a']);
  const okStatus = await roomTool.execute('c', { action: 'status' });
  assert.match(okStatus.content[0].text, /本会话房 A/);
  const reqCountBeforeBlocked = requests.length;
  await assert.rejects(() => roomTool.execute('c', { action: 'status', deliveryId: 'room-b' }), /未关联该小黑屋/);
  assert.equal(requests.length, reqCountBeforeBlocked);

  const deliveries = await deliveryTool.execute('c', { action: 'list' });
  assert.deepEqual(deliveries.details.deliveries.map(d => d.id), ['room-a', 'del-d']);
  await assert.rejects(() => deliveryTool.execute('c', { action: 'status', deliveryId: 'room-b' }), /未关联该小黑屋/);
  const normalDelivery = await deliveryTool.execute('c', { action: 'status', deliveryId: 'del-d' });
  assert.equal(normalDelivery.details.id, 'del-d');

  // Starting a room immediately authorizes it in the same turn via onRoomStarted.
  const started = await roomTool.execute('c', { action: 'start', title: '新房' });
  assert.equal(started.details.deliveryId, 'room-new');
  const startedStatus = await roomTool.execute('c', { action: 'status', deliveryId: 'room-new' });
  assert.match(startedStatus.content[0].text, /新房/);
});

test('Workbench client re-pairs on 401, mints delivery ticket URLs, and streams SSE events', async t => {
  const stateDir = temp(t), origin = 'http://127.0.0.1:4567';
  writeFileSync(join(stateDir, 'workbench.json'), JSON.stringify({ origin, bootstrap: 'bootstrap' }));
  let pairCount = 0, sessionCalls = 0;
  const encoder = new TextEncoder();
  const client = createWorkbenchClient(stateDir, { fetchImpl: async (url, options) => {
    const { pathname } = new URL(url);
    if (pathname === '/api/tickets') return Response.json({ url: `${origin}/#ticket=ticket-${pairCount + 1}` });
    if (pathname === '/api/pair') {
      pairCount++;
      return Response.json({ csrf: `csrf-${pairCount}` }, { headers: { 'Set-Cookie': `god_workbench=sess-${pairCount}; Path=/` } });
    }
    if (pathname === '/api/deliveries') {
      if (options.headers.Cookie === 'god_workbench=sess-1' && pairCount === 1) {
        return Response.json({ error: { code: 'pair_expired', message: 'expired' } }, { status: 401 });
      }
      return Response.json({ deliveries: [] });
    }
    if (pathname === '/api/session') {
      sessionCalls++;
      return Response.json({ csrf: `csrf-${pairCount}`, eventCursor: 10 });
    }
    if (pathname === '/api/events') {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: ready\ndata: {}\n\n'));
          controller.enqueue(encoder.encode('event: room_activity\ndata: {"roomId":"room-1","member":"dev","activity":null}\n\n'));
          controller.enqueue(encoder.encode('id: 11\nevent: change\ndata: {"deliveryId":"room-1"}\n\n'));
          options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return Response.json({});
  } });

  assert.deepEqual(await client.get('/api/deliveries'), { deliveries: [] });
  assert.equal(pairCount, 2);
  assert.equal(await client.ticketUrl('room-1'), `${origin}/?delivery=room-1#ticket=ticket-3`);

  const received = [];
  const gotChange = Promise.withResolvers();
  const sub = client.subscribe(evt => {
    received.push(evt);
    if (evt.event === 'change') gotChange.resolve(evt);
  });
  t.after(() => sub.stop());
  assert.deepEqual(await gotChange.promise, { event: 'change', data: { deliveryId: 'room-1' } });
  assert.deepEqual(received[0], { event: 'room_activity', data: { roomId: 'room-1', member: 'dev', activity: null } });
  assert.equal(received.length, 2);
  assert.equal(sessionCalls, 1);
  sub.stop();
  await sub.done;
});
