import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { parse } from '../bin/darwin.mjs';
import { buildDarwinSystemPrompt, cliSettingsPath, commands, createDarwinSession, createPermissionGuard, extractPromptImages, formatApprovalPreview, formatResumeSession, formatSessionTime,
  isSlashCommand, listProjectFiles, loadCliSettings, loadRuntimeConfig, localizedCommands, parseCliArgs, registerDarwinProviders, resolveResumeSession, resolveServiceTier, runDarwinCli, saveCliSettings, shortSessionId, summarizeToolResult } from '../src/darwin-runtime.mjs';
import { defaultHistoryPath, recordAlternative } from '../src/darwin-history.mjs';
import { PRIVATE_INLINE_AUTH } from '../src/darwin-native-config.mjs';
import { formatTraceDisplay, hasUnverifiedActionClaim } from '../src/darwin-trace.mjs';
import { DEFAULT_STATUS_LINE_ITEMS } from '../src/darwin-i18n.mjs';
import { formatVisionContextBlock, isImageUnsupportedError, matchAvailableModel, normalizeVisionModel, shouldProxyVision, stripImageBlocksFromMessages } from '../src/darwin-vision.mjs';
import { clarifyPrompt, execPrompt, parsePlanSteps, planModeGuidance, resolveExecTarget, splitPrompt, specPrompt } from '../src/darwin-workflows.mjs';

const bin = fileURLToPath(new URL('../bin/darwin.mjs', import.meta.url));

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'darwin-runtime-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'project');
  const configPath = join(dir, 'config.json');
  const stateDir = join(dir, 'state');
  mkdirSync(cwd);
  const config = { stateDir, projects: { example: cwd } };
  return { cwd, dir, configPath, stateDir, config };
}

function visible(output, pattern) {
  return new Promise(resolve => {
    const listen = chunk => {
      const text = chunk.toString();
      if (pattern.test(text)) { output.off('data', listen); resolve(text); }
    };
    output.on('data', listen);
  });
}

test('formats session times by local calendar day', () => {
  const now = new Date(2026, 2, 9, 8, 5);
  assert.equal(formatSessionTime(new Date(2026, 2, 9, 7, 4), now), 'Today 07:04');
  assert.equal(formatSessionTime(new Date(2026, 2, 8, 22, 6), now), 'Yesterday 22:06');
  assert.equal(formatSessionTime(new Date(2026, 2, 9, 7, 4), now, 'zh'), '今天 07:04');
  assert.equal(formatSessionTime(new Date(2026, 2, 8, 22, 6), now, 'zh'), '昨天 22:06');
  assert.equal(formatSessionTime(new Date(2026, 0, 3, 12, 0), now), '01-03 12:00');
  assert.equal(formatSessionTime(new Date(2025, 11, 31, 23, 59), now), '2025-12-31 23:59');
  assert.equal(formatSessionTime('not a date', now), '');
  assert.equal(formatSessionTime(undefined, now), '');
});

test('formats resume items with compact display metadata and a full searchable ID', () => {
  const id = '12345678-1234-4234-8123-123456789abc';
  const now = new Date(2026, 2, 9, 8, 5);
  const created = new Date(2026, 2, 8, 22, 6);
  assert.deepEqual(formatResumeSession({ id, firstMessage: '  First\n\t message  ', created, modified: now, messageCount: 4 },
    { currentId: id, now }), {
    value: id, label: 'First message', description: 'Today 08:05 · 4 msgs · 12345678', badge: 'current', searchText: id,
  });
  assert.deepEqual(formatResumeSession({ id, firstMessage: '  First\n\t message  ', created, modified: now, messageCount: 4 },
    { currentId: id, now, language: 'zh' }), {
    value: id, label: 'First message', description: '今天 08:05 · 4 条 · 12345678', badge: '当前', searchText: id,
  });
  assert.deepEqual(formatResumeSession({ id, name: 'Named session', firstMessage: 'Ignored', created, messageCount: 0 }, { now }), {
    value: id, label: 'Named session', description: 'Yesterday 22:06 · 12345678', badge: undefined, searchText: id,
  });
});

test('marks only argument-taking slash commands for composer completion', () => {
  assert.deepEqual(commands.slice(0, 12).map(command => command.name),
    ['/help', '/clarify', '/split', '/spec', '/plan', '/exec', '/tea', '/alt', '/deliver', '/room', '/fix', '/goal']);
  assert.deepEqual(commands.filter(command => command.takesArg === true).map(command => command.name),
    ['/clarify', '/split', '/spec', '/tea', '/alt', '/deliver', '/room', '/fix']);
  assert.deepEqual(commands.filter(command => command.takesArg === false).map(command => command.name),
    ['/help', '/plan', '/exec', '/goal', '/agents', '/connect', '/skills', '/diff', '/mcp', '/trace', '/model', '/thinking', '/fast', '/ultrafast', '/speed', '/compact', '/session', '/setting', '/statusline', '/resume', '/clear', '/exit']);
});

test('resolveResumeSession supports exact IDs, unique prefixes and UUIDv7 short suffixes', () => {
  const sessions = [
    { id: '01a29726-29e3-7724-aba1-42ee556a56cb' },
    { id: '01a29726-2a6b-7724-aba1-42f00a251792' },
    { id: 'bb445566-3333-4333-8333-333333333333' },
  ];
  assert.equal(shortSessionId(sessions[0].id), '556a56cb');
  assert.equal(shortSessionId(sessions[2].id), 'bb445566');
  assert.equal(resolveResumeSession(sessions, sessions[0].id).id, sessions[0].id);
  assert.equal(resolveResumeSession(sessions, '556A56CB').id, sessions[0].id);
  assert.equal(resolveResumeSession(sessions, '01a29726-2a6b').id, sessions[1].id);
  assert.equal(resolveResumeSession(sessions, 'bb44').id, sessions[2].id);
  assert.throws(() => resolveResumeSession(sessions, '01a29726'), /匹配到多个会话（01a29726-29e3-7724-aba1-42ee556a56cb、01a29726-2a6b-7724-aba1-42f00a251792）/);
  assert.throws(() => resolveResumeSession(sessions, 'deadbeef'), /当前目录找不到会话 deadbeef/);
  assert.throws(() => resolveResumeSession(sessions, '   '), /请指定要恢复的会话 ID 或简写/);
});

test('native workflow prompts carry their input and core contracts', () => {
  for (const [prompt, fragments] of [
    [clarifyPrompt('Clarify imports'), ['Clarify imports', '不修改代码', '只读工具', '决策树', '主要取舍', '[PENDING]']],
    [splitPrompt('Split imports'), ['Split imports', '不写实施计划', '不派子代理', '单执行者上下文边界', '集成验证依赖', '集成验收责任人']],
    [specPrompt('Specify imports'), ['Specify imports', '源码证据', '不修改生产代码', '/clarify', '深模块边界', 'test seams', 'D-*', '回滚']],
    [planModeGuidance('/state/plan.md'), ['/state/plan.md', 'write / edit', '垂直切片', 'P-001', 'status: pending|in_progress|done|blocked',
      'depends', 'writes', 'acceptance', 'verify', '最终集成验证', '等待用户确认', '/exec']],
    [execPrompt({ targetPath: '/state/plan.md', note: 'Skip the network' }), ['/state/plan.md', 'git status', 'depends', 'pending', 'blocked',
      'darwin_subagent', '禁止它再派子代理', 'background: true', 'writes 互不重叠', '运行 verify', '通过后才在计划文件中标记为 done',
      '最终集成验证', '不要自行 git commit 或 git push', 'Skip the network']],
  ]) {
    for (const fragment of fragments) assert.ok(prompt.includes(fragment), fragment);
  }
});

test('resolves /exec to an explicit file or the current session plan with an optional note', t => {
  const { cwd } = fixture(t);
  const planPath = join(cwd, 'session.md');
  const explicit = join(cwd, 'other.md');
  const options = { cwd, planPath };
  writeFileSync(explicit, 'Other plan');
  assert.throws(() => resolveExecTarget(options), /未找到当前会话的计划文件/);
  assert.throws(() => resolveExecTarget({ ...options, value: 'absent.md 备注' }), /找不到计划文件：absent\.md/);
  assert.throws(() => resolveExecTarget({ ...options, value: '.' }), /找不到计划文件：\./);
  writeFileSync(planPath, 'Session plan');
  assert.deepEqual(resolveExecTarget(options), { targetPath: planPath, note: '' });
  assert.deepEqual(resolveExecTarget({ ...options, value: '  other.md  先只执行 P-001  ' }), { targetPath: explicit, note: '先只执行 P-001' });
  assert.deepEqual(resolveExecTarget({ ...options, value: explicit }), { targetPath: explicit, note: '' });
  assert.deepEqual(resolveExecTarget({ ...options, value: '先验证离线行为' }), { targetPath: planPath, note: '先验证离线行为' });
});

test('lists shallow project files outside Git and respects Git tracking and excludes inside it', t => {
  const { cwd } = fixture(t);
  for (const dir of ['.git', 'node_modules', 'dist', 'a/b/c/d']) mkdirSync(join(cwd, dir), { recursive: true });
  for (const path of ['main.mjs', '文件 名.md', '.git/internal', 'node_modules/module', 'dist/bundle', 'a/b/c/visible', 'a/b/c/d/hidden']) {
    writeFileSync(join(cwd, path), 'fixture');
  }
  assert.deepEqual(listProjectFiles(cwd).sort(), ['a/b/c/visible', 'main.mjs', '文件 名.md']);

  assert.equal(spawnSync('git', ['init', '-q'], { cwd }).status, 0);
  writeFileSync(join(cwd, '.gitignore'), 'node_modules/\ndist/\n');
  assert.equal(spawnSync('git', ['add', 'main.mjs'], { cwd }).status, 0);
  assert.deepEqual(listProjectFiles(cwd).sort(), ['.gitignore', 'a/b/c/d/hidden', 'a/b/c/visible', 'main.mjs', '文件 名.md']);
});

test('summarizes tool results and keeps bounded, readable output for details', () => {
  const result = text => ({ content: [{ type: 'text', text }], details: { internal: true } });
  assert.deepEqual(summarizeToolResult('bash', result('first\n\n  second\nlast\n'), false), {
    preview: 'last (3 lines)', details: ['first\n\n  second\nlast'],
  });
  assert.deepEqual(summarizeToolResult('bash', result('first\n\n  second\nlast\n'), false, { language: 'zh' }), {
    preview: 'last（共 3 行）', details: ['first\n\n  second\nlast'],
  });
  assert.equal(summarizeToolResult('bash', 'first\nsecond', false).preview, 'first · second');
  assert.deepEqual(summarizeToolResult('bash', result('\n '), false), { preview: '(no output)', details: [] });
  assert.deepEqual(summarizeToolResult('bash', result('\n '), false, { language: 'zh' }), { preview: '（无输出）', details: [] });
  assert.deepEqual(summarizeToolResult('bash', result('build started\n\x1b[31mError: missing file\x1b[0m\nCommand exited with code 1'), true), {
    preview: 'Error: missing file', details: ['build started\nError: missing file\nCommand exited with code 1'],
  });
  assert.deepEqual(summarizeToolResult('read', result('# Heading\nbody'), false), { preview: '# Heading', details: ['# Heading\nbody'] });
  assert.equal(summarizeToolResult('grep', result('a.js:1:alpha\nb.js:4:beta'), false).preview, '2 items · a.js:1:alpha');
  assert.equal(summarizeToolResult('grep', result('a.js:1:alpha\nb.js:4:beta'), false, { language: 'zh' }).preview, '2 条 · a.js:1:alpha');
  assert.deepEqual(summarizeToolResult('bash', 'external result\nnext line', false), {
    preview: 'external result · next line', details: ['external result\nnext line'],
  });
  assert.equal(summarizeToolResult('custom', { text: 'plain result' }, false).preview, 'plain result');
  const long = summarizeToolResult('bash', ('line\n').repeat(24) + 'x'.repeat(150), false);
  assert.equal(long.details[0].split('\n').length, 24);
  assert.equal(long.preview.length, 120);
  assert.match(long.preview, / \(25 lines\)$/);
});

test('formats bounded approval previews for bash, edit, and write', () => {
  assert.equal(formatApprovalPreview('bash', { command: 'git status --short' }), '$ git status --short');
  assert.equal(formatApprovalPreview('edit', { file_path: 'config.json', oldText: 'before', newText: 'after' }),
    'config.json\n- before\n+ after');
  assert.equal(formatApprovalPreview('edit', { path: 'config.json', edits: [{ oldText: 'a\nb\nc', newText: 'x\ny\nz' }] }),
    'config.json\n- a\n- b\n+ x\n+ y\n…');
  assert.equal(formatApprovalPreview('write', { path: 'notes.md', content: 'one\ntwo\nthree\nfour\n' }),
    'notes.md\n4 行\none\ntwo\nthree\n…');
});

test('approval previews show subagent roles, modes and bounded tasks, and room targets', () => {
  assert.equal(formatApprovalPreview('darwin_subagent', { tasks: [
    { role: 'reviewer', task: 'Inspect\n  tests' },
    { role: 'developer', mode: 'write', task: 'x'.repeat(90) },
  ] }), `reviewer (read) · Inspect tests\ndeveloper (write) · ${'x'.repeat(79)}…`);
  assert.equal(formatApprovalPreview('darwin_subagent', { task: 'Update tests', mode: 'write' }), '子代理 #1 (write) · Update tests');
  assert.equal(formatApprovalPreview('darwin_subagent', { action: 'send', agentId: 'sub-1', message: 'Continue' }), 'send · sub-1 · Continue');
  assert.equal(formatApprovalPreview('darwin_subagent', { action: 'wait', agentIds: ['sub-1', 'sub-2'] }), 'wait · sub-1, sub-2');
  assert.equal(formatApprovalPreview('darwin_subagent', { action: 'connect', agent: 'codex', sessionId: 'external-1' }), 'connect · codex · external-1');
  assert.equal(formatApprovalPreview('darwin_room', { action: 'start', title: 'Local requirement', templateId: 'team' }),
    'start · Local requirement · team');
  assert.equal(formatApprovalPreview('darwin_room', { action: 'message', deliveryId: 'delivery-1', text: 'Proceed' }),
    'message · delivery-1 · Proceed');
});

test('parses the Agent flags without changing the gateway parser', () => {
  assert.deepEqual(parseCliArgs([]), {});
  assert.deepEqual(parseCliArgs(['--mode', 'plan', '--model', 'custom/team/model', '-p', 'hello', '-c', '--plain', '--config', 'dev.json']), {
    mode: 'plan', modelSpec: 'custom/team/model', prompt: 'hello', continueLast: true, plain: true, configPath: 'dev.json',
  });
  assert.deepEqual(parseCliArgs(['--yolo', '--print', 'hello', '--resume', 'session-id']),
    { mode: 'full-auto', prompt: 'hello', resumeId: 'session-id' });
  assert.deepEqual(parseCliArgs(['--dangerously-skip-permissions', '--continue']), { mode: 'full-auto', continueLast: true });
  assert.deepEqual(parseCliArgs(['--thinking', 'xhigh', '--speed', 'ultrafast']), { thinkingLevel: 'xhigh', speed: 'ultrafast' });
  assert.throws(() => parseCliArgs(['--mode', 'invalid']), /权限模式/);
  assert.throws(() => parseCliArgs(['--mode', 'ask']), /权限模式须为 plan \/ auto-edit \/ full-auto/);
  assert.throws(() => parseCliArgs(['--model', 'id']), /provider\/id/);
  assert.throws(() => parseCliArgs(['--thinking', 'extreme']), /思考深度须为 off \/ minimal \/ low \/ medium \/ high \/ xhigh \/ max/);
  assert.throws(() => parseCliArgs(['--speed', 'slow']), /速度档位须为 default \/ flex \/ fast \/ ultrafast \/ priority/);
  assert.throws(() => parseCliArgs(['--resume']), /缺少参数/);
  assert.throws(() => parseCliArgs(['--resume', 'id', '-c']), /只能选一个/);
  assert.throws(() => parseCliArgs(['--project', 'legacy']), /未知参数/);
  assert.deepEqual(parse(['status', '--json']), { command: 'status', json: true });
  assert.deepEqual(parse(['logs', '--lines', '17']), { command: 'logs', lines: 17 });
  assert.deepEqual(parse(['--plain']), { command: 'help' });
});

test('resolves service tier from speed with model and provider overrides', () => {
  const model = { provider: 'openai', id: 'chat' };
  const config = { modelProviders: { openai: { speedMap: { flex: 'economy', ultrafast: 'burst' },
    models: [{ id: 'chat', speedMap: { ultrafast: 'model-burst' } }] } } };
  assert.equal(resolveServiceTier({ model }), undefined);
  assert.equal(resolveServiceTier({ speed: 'default', model, config }), undefined);
  assert.equal(resolveServiceTier({ speed: 'fast', model }), 'priority');
  assert.equal(resolveServiceTier({ speed: 'fast', model: { ...model, provider: 'openai-codex' } }), 'priority');
  assert.equal(resolveServiceTier({ speed: 'fast', model, config }), 'fast');
  assert.equal(resolveServiceTier({ speed: 'fast', model: { ...model, provider: 'proxy' } }), 'fast');
  assert.equal(resolveServiceTier({ speed: 'ultrafast', model }), 'ultrafast');
  assert.equal(resolveServiceTier({ speed: 'ultrafast', model, config }), 'model-burst');
  assert.equal(resolveServiceTier({ speed: 'flex', model, config }), 'economy');
});

test('all three modes allow read tools and read actions without confirming', async () => {
  const reads = {
    read: [''], grep: [''], find: [''], ls: [''], darwin_tea: [''],
    darwin_history: ['list'], darwin_memory: ['recall', 'status'],
    darwin_issues: ['list', 'view'], darwin_delivery: ['list', 'status'],
    darwin_room: ['list', 'templates', 'playbooks', 'status'],
  };
  for (const mode of ['plan', 'auto-edit', 'full-auto']) {
    const guard = createPermissionGuard({ getMode: () => mode, confirm: () => assert.fail('read should not ask') });
    for (const [toolName, actions] of Object.entries(reads)) {
      for (const action of actions) assert.equal(await guard({ toolName, input: { action } }), undefined);
    }
  }
});

test('subagent permissions use resolved modes for both spawns and connections', async t => {
  const config = { subagentProfiles: { writer: { agent: 'codex', mode: 'write' }, reader: { agent: 'claude', mode: 'read' } } };
  const reads = [{ task: 'Inspect' }, { task: 'Inspect', mode: 'read' }, { tasks: [{ task: 'Inspect' }, { task: 'Review', mode: 'read' }] },
    { profile: 'writer', tasks: [{ task: 'Inspect', mode: 'read' }] },
    { action: 'connect', profile: 'reader' }, { action: 'connect', agent: 'codex', sessionId: 'existing' }];
  const writes = [{ task: 'Edit', mode: 'write' }, { task: 'Edit', profile: 'writer' },
    { profile: 'writer', tasks: [{ task: 'Edit' }] },
    { action: 'spawn', tasks: [{ task: 'Inspect' }, { task: 'Edit', profile: 'writer' }] },
    { action: 'connect', profile: 'writer' }, { action: 'connect', agent: 'codex', mode: 'write' }];
  for (const mode of ['plan', 'auto-edit', 'full-auto']) {
    const confirm = t.mock.fn(async () => 'y');
    const guard = createPermissionGuard({ getMode: () => mode, confirm, config });
    for (const input of reads) assert.equal(await guard({ toolName: 'darwin_subagent', input }), undefined);
    for (const action of ['list', 'status', 'wait', 'abort', 'send']) {
      assert.equal(await guard({ toolName: 'darwin_subagent', input: { action, mode: 'write' } }), undefined);
    }
    assert.equal(await guard({ toolName: 'notify_main', input: { message: 'Ready' } }), undefined);
  assert.equal(await guard({ toolName: 'darwin_steps', input: { steps: [{ title: 'Step 1', status: 'in_progress' }] } }), undefined);
    assert.equal(confirm.mock.callCount(), 0);
    for (const input of writes) {
      const decision = await guard({ toolName: 'darwin_subagent', input });
      assert.equal(decision?.block, mode === 'plan' ? true : undefined);
    }
    assert.deepEqual(confirm.mock.calls.map(call => call.arguments[0]), mode === 'auto-edit'
      ? writes.map(input => ({ toolName: 'darwin_subagent', input })) : []);
  }
});

test('room start and message require separate approvals in Auto-edit', async t => {
  const confirm = t.mock.fn(async ({ input }) => input.action === 'start' ? 'a' : 'n');
  const guard = createPermissionGuard({ getMode: () => 'auto-edit', confirm });
  const start = { toolName: 'darwin_room', input: { action: 'start', title: 'Local requirement' } };
  const message = { toolName: 'darwin_room', input: { action: 'message', deliveryId: 'delivery-1', text: 'Proceed' } };
  assert.equal(await guard(start), undefined);
  assert.equal(await guard(start), undefined);
  assert.deepEqual(await guard(message), { block: true, reason: '用户取消了该操作。' });
  assert.deepEqual(confirm.mock.calls.map(call => call.arguments[0]), [start, message]);
});

test('Plan blocks edits, shell, and external changes while Full-auto permits them', async () => {
  for (const mode of ['plan', 'full-auto']) {
    const guard = createPermissionGuard({ getMode: () => mode, confirm: () => assert.fail('should not ask') });
    for (const [toolName, action] of [
      ['write'], ['edit'], ['bash'], ['darwin_delivery', 'start'], ['darwin_delivery', 'decide'],
      ['darwin_room', 'start'], ['darwin_room', 'message'],
      ['darwin_issues', 'watch_task'], ['darwin_history', 'record'], ['darwin_memory', 'retain'], ['mcp__server__search'],
    ]) {
      const result = await guard({ toolName, input: { action } });
      if (mode === 'plan') assert.deepEqual(result, {
        block: true, reason: '当前为 Plan 只读规划模式，输入 /plan 或按 Shift+Tab 退出后再修改。',
      });
      else assert.equal(result, undefined);
    }
  }
});

test('Plan allows only writes and edits to its own plan file', async t => {
  const { cwd, stateDir } = fixture(t);
  const planPath = join(stateDir, 'cli-plans', 'session.md');
  const other = join(cwd, 'project.txt');
  writeFileSync(other, 'unchanged');
  const guard = createPermissionGuard({ getMode: () => 'plan', getPlanPath: () => planPath, cwd,
    confirm: () => assert.fail('Plan should not ask for approval') });
  const check = (toolName, path) => guard({ toolName, input: { path } });
  assert.equal(await check('write', planPath), undefined);
  assert.equal(existsSync(planPath), false);
  writeFileSync(planPath, 'draft');
  assert.equal(await check('edit', '../state/cli-plans/session.md'), undefined);
  const blocked = { block: true,
    reason: `当前为 Plan 规划模式，仅允许写入计划文件（${planPath}）；输入 /plan 或按 Shift+Tab 退出后再修改其他文件或执行命令。` };
  assert.deepEqual(await check('write', other), blocked);
  assert.deepEqual(await check('edit', `${dirname(planPath)}/../../project/project.txt`), blocked);
  assert.deepEqual(await check('bash', planPath), blocked);

  unlinkSync(planPath);
  symlinkSync(other, planPath);
  assert.deepEqual(await check('write', planPath), blocked);
  unlinkSync(planPath);
  linkSync(other, planPath);
  assert.deepEqual(await check('edit', planPath), blocked);
  rmSync(dirname(planPath), { recursive: true });
  symlinkSync(cwd, dirname(planPath));
  assert.deepEqual(await check('write', planPath), blocked);
});

test('Auto-edit skips file approvals, accepts once, remembers tool approvals, and blocks declines', async () => {
  let mode = 'auto-edit';
  const answers = ['y', 'a', 'a', 'n', null];
  const calls = [];
  const guard = createPermissionGuard({
    getMode: () => mode,
    confirm: async request => { calls.push(request); return answers.shift(); },
  });
  const check = (toolName, input = {}) => guard({ toolName, input });
  assert.equal(await check('write', { path: 'new.txt' }), undefined);
  assert.equal(await check('edit'), undefined);
  assert.equal(await check('bash'), undefined);
  assert.equal(await check('bash'), undefined);
  assert.equal(await check('bash'), undefined);
  assert.equal(await check('darwin_delivery', { action: 'start' }), undefined);
  assert.equal(await check('darwin_delivery', { action: 'start' }), undefined);
  assert.deepEqual(await check('darwin_delivery', { action: 'decide' }), { block: true, reason: '用户取消了该操作。' });
  assert.deepEqual(await check('mcp__server__tool'), { block: true, reason: '用户取消了该操作。' });
  assert.deepEqual(calls.map(call => call.toolName), ['bash', 'bash', 'darwin_delivery', 'darwin_delivery', 'mcp__server__tool']);
  mode = 'plan';
  assert.equal((await check('bash')).block, true);
});

test('defaults native sessions to Auto-edit and honors the configured defaultMode', async t => {
  const { cwd, configPath, config } = fixture(t);
  config.defaultModel = 'fixture/local';
  config.modelProviders = { fixture: { baseUrl: 'http://127.0.0.1:1234/v1', allowLocal: true, models: [{ id: 'local' }] } };
  for (const [defaultMode, expected] of [[undefined, 'auto-edit'], ['full-auto', 'full-auto']]) {
    writeFileSync(configPath, JSON.stringify({ ...config, defaultMode }));
    const active = await createDarwinSession({ cwd, ...loadRuntimeConfig(configPath, cwd), env: {} });
    try { assert.equal(active.getMode(), expected); }
    finally { await active.dispose(); }
  }
  writeFileSync(configPath, JSON.stringify({ ...config, defaultMode: 'ask' }));
  assert.throws(() => loadRuntimeConfig(configPath, cwd), /defaultMode 必须为 auto-edit、full-auto 或 plan。/);
});

test('loads missing and development configs, registers providers, and protects inline credentials', t => {
  const { cwd, stateDir, configPath, config } = fixture(t);
  assert.deepEqual(loadRuntimeConfig(configPath, cwd), {
    config: {}, stateDir: join(homedir(), '.local/state/darwin'), projectId: 'project',
  });
  config.modelProviders = {
    proxy: { baseUrl: 'https://openai.example.invalid/v1', apiKeyEnv: 'PROXY_KEY', models: [
      { id: 'team/chat' }, { id: 'limited', efforts: ['high', 'max'] },
      { id: 'mapped', thinkingLevelMap: { high: 'deep' } }, { id: 'no-reasoning', reasoning: false },
    ] },
    bespoke: { baseUrl: 'https://anthropic.example.invalid', api: 'anthropic-messages', models: [{ id: 'sonnet', reasoning: true }], apiKeyEnv: 'BESPOKE_KEY' },
  };
  const devPath = join(cwd, 'config.json');
  assert.equal(spawnSync('git', ['init', '-q', cwd]).status, 0);
  writeFileSync(devPath, JSON.stringify(config));
  const resolved = loadRuntimeConfig(devPath, cwd);
  assert.deepEqual(resolved, { config, stateDir, projectId: 'example' });
  const registered = new Map();
  const registry = { registerProvider: (name, spec) => registered.set(name, spec) };
  registerDarwinProviders(registry, resolved.config, { PROXY_KEY: 'synthetic-proxy', BESPOKE_KEY: 'synthetic-bespoke' });
  assert.equal(registered.get('proxy').api, 'openai-completions');
  assert.equal(registered.get('proxy').apiKey, 'synthetic-proxy');
  const [chat, limited, mapped, noReasoning] = registered.get('proxy').models;
  assert.equal(chat.id, 'team/chat');
  assert.equal(chat.reasoning, true);
  assert.deepEqual(chat.thinkingLevelMap, { xhigh: 'xhigh', max: 'max' });
  assert.deepEqual(limited.thinkingLevelMap, { minimal: null, low: null, medium: null, high: 'high', xhigh: null, max: 'max' });
  assert.deepEqual(mapped.thinkingLevelMap, { high: 'deep' });
  assert.equal(noReasoning.reasoning, false);
  assert.equal(noReasoning.thinkingLevelMap, undefined);
  assert.equal(registered.get('bespoke').api, 'anthropic-messages');
  assert.equal(registered.get('bespoke').apiKey, 'synthetic-bespoke');
  assert.equal(registered.get('bespoke').models[0].reasoning, true);

  delete config.modelProviders.proxy.apiKeyEnv;
  config.modelProviders.proxy.apiKey = 'synthetic-private';
  writeFileSync(devPath, JSON.stringify(config), { mode: 0o600 });
  assert.throws(() => loadRuntimeConfig(devPath, cwd), /私有配置文件/);
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  registerDarwinProviders(registry, loadRuntimeConfig(configPath, cwd).config, {});
  assert.equal(registered.get('proxy').apiKey, 'synthetic-private');
  assert.throws(() => registerDarwinProviders(registry, config, {}), /内联密钥须来自私有配置/);
});

test('Magpie overlays preserve private native credentials and register per-model settings', t => {
  const { cwd, dir, configPath, config } = fixture(t);
  config.modelProviders = { native: { baseUrl: 'https://native.example.invalid/v1', apiKey: 'synthetic-native',
    compat: { supportsStore: false }, models: [{ id: 'native-model' }] } };
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const model = { id: 'gateway-model', name: 'Gateway model', api: 'openai-responses', reasoning: true,
    compat: { supportsStrictMode: true }, thinkingLevelMap: { off: null, medium: 'medium' },
    contextWindow: 160_000, maxTokens: 8_000 };
  const magpie = { baseUrl: 'http://localhost:1234/v1', apiKey: '!overlay$key', api: 'openai-completions',
    compat: { sendSessionAffinityHeaders: true }, models: [model] };
  writeFileSync(join(dir, 'magpie-models.json'), JSON.stringify({ providers: { magpie } }));
  writeFileSync(join(dir, 'magpie-startup.json'), JSON.stringify({ defaultProvider: 'magpie', defaultModel: model.id }));

  const merged = loadRuntimeConfig(configPath, cwd).config;
  assert.equal(merged[PRIVATE_INLINE_AUTH], true);
  assert.deepEqual(merged.modelProviders, config.modelProviders);
  assert.deepEqual(merged.magpieDefaultModel, { provider: 'magpie', id: model.id });
  const registered = new Map();
  registerDarwinProviders({ registerProvider: (name, spec) => registered.set(name, spec) }, merged, {});
  assert.equal(registered.get('native').apiKey, config.modelProviders.native.apiKey);
  assert.deepEqual(registered.get('native').compat, config.modelProviders.native.compat);
  assert.deepEqual(registered.get('magpie'), { ...magpie, apiKey: '$!overlay$$key', models: [
    { input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...model },
  ] });
});

test('Magpie overlay fields come only from bounded adjacent files with allowed URLs', t => {
  const { cwd, dir, configPath, config } = fixture(t);
  const modelsPath = join(dir, 'magpie-models.json');
  const magpie = { baseUrl: 'http://localhost.example.invalid/v1', models: [{ id: 'model' }] };
  writeFileSync(configPath, JSON.stringify({ ...config, magpieProviders: { magpie }, magpieDefaultModel: { provider: 'magpie', id: 'model' } }));
  writeFileSync(modelsPath, JSON.stringify({ providers: { magpie } }));
  writeFileSync(join(dir, 'magpie-startup.json'), '{}');
  assert.deepEqual(loadRuntimeConfig(configPath, cwd).config, config);
  writeFileSync(modelsPath, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));
  assert.throws(() => loadRuntimeConfig(configPath, cwd), /magpie-models\.json.*4 MiB/);
});

test('session startup prefers the available Magpie model and respects explicit selection or the native fallback', async t => {
  const { cwd, dir, configPath, config } = fixture(t);
  config.defaultModel = 'native/native-model';
  config.modelProviders = { native: { baseUrl: 'http://127.0.0.1:1234/v1', allowLocal: true, models: [{ id: 'native-model' }] } };
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(join(dir, 'magpie-models.json'), JSON.stringify({ 'providers.magpie': {
    baseUrl: 'http://[::1]:1234/v1', models: [{ id: 'gateway-model', api: 'openai-responses', reasoning: true,
      thinkingLevelMap: { medium: 'medium', high: 'high' } }],
  } }));
  const startup = join(dir, 'magpie-startup.json');
  writeFileSync(startup, JSON.stringify({ defaultProvider: 'magpie', defaultModel: 'gateway-model' }));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(dir, 'pi');
  t.after(() => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  });

  const start = selection => createDarwinSession({ cwd, ...loadRuntimeConfig(configPath, cwd), readOnly: true, env: {}, ...selection });
  async function assertSelection(selection, model, level) {
    const { session, planPath, dispose } = await start(selection);
    try {
      assert.equal(`${session.model.provider}/${session.model.id}`, model);
      assert.equal(session.thinkingLevel, level);
      assert.equal(planPath, undefined);
    } finally { await dispose(); }
  }
  await assertSelection({}, 'magpie/gateway-model', 'medium');
  await assertSelection({ thinkingLevel: 'high' }, 'magpie/gateway-model', 'high');
  await assertSelection({ modelSpec: 'native/native-model' }, 'native/native-model', 'off');
  await assert.rejects(start({ modelSpec: 'magpie/unavailable' }), /模型 magpie\/unavailable 不可用/);
  for (const overlay of [{}, { defaultProvider: 'magpie', defaultModel: 'unavailable' }]) {
    writeFileSync(startup, JSON.stringify(overlay));
    await assertSelection({}, 'native/native-model', 'off');
  }
});

test('system prompt includes bounded root instructions, actual skills and shelved project alternatives', t => {
  const { cwd, stateDir } = fixture(t);
  writeFileSync(join(cwd, 'DARWIN.md'), 'Darwin project instructions');
  writeFileSync(join(cwd, 'AGENTS.md'), 'Agents project instructions');
  writeFileSync(join(cwd, 'CLAUDE.md'), 'Claude project instructions\n' + 'x'.repeat(16_384) + 'unread-trailer');
  const skill = join(cwd, '.darwin', 'skills', 'fixture');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: runtime-fixture\ndescription: Runtime skill evidence\n---\nBody');
  const storePath = defaultHistoryPath({ stateDir });
  recordAlternative({ storePath, project: 'example', topic: 'Queue tradeoff', alternative: 'Use the small queue' });
  recordAlternative({ storePath, project: 'other', topic: 'Other project', alternative: 'Excluded here' });
  const prompt = buildDarwinSystemPrompt({ cwd, stateDir, projectId: 'example' });
  assert.match(prompt, /工具使用原则：[^\n]*\n\n真实性红线：[^\n]*后台派发[^\n]*拿到派发回执后再如实汇报/);
  assert.match(prompt, /核心研发流支持 \/clarify[^\n]*\/split[^\n]*\/spec[^\n]*\/plan[^\n]*\/exec/);
  for (const text of ['Darwin project instructions', 'Agents project instructions', 'Claude project instructions',
    'darwin_tea', 'darwin_subagent', 'darwin_room',
    'runtime-fixture', 'Runtime skill evidence', join(skill, 'SKILL.md'), '未发生的历史', 'Queue tradeoff', 'Use the small queue']) {
    assert.ok(prompt.includes(text), text);
  }
  assert.doesNotMatch(prompt, /Other project|unread-trailer/);
});

test('detects action claims only in the final completed assistant reply of a tool-free turn', () => {
  const assistant = (text, stopReason = 'stop') => ({ role: 'assistant', stopReason, content: [{ type: 'text', text }] });
  const claim = assistant('已调用 darwin_subagent');
  for (const text of ['已调用 darwin_subagent', '我直接让 Codex 执行', '正在连接子代理', '结果已返回', 'I have updated the file', "I've just deployed the service"]) {
    assert.equal(hasUnverifiedActionClaim([assistant(text)]), true, text);
  }
  for (const text of ['答案是 42', '没有调用', '尚未派活给 Codex', '没有派活给 Claude', '无法派活给 AGY',
    '你可以直接运行', '你可以直接派活给子代理', 'I have not updated the file', '示例\n```text\n已调用 darwin_subagent\n```']) {
    assert.equal(hasUnverifiedActionClaim([assistant(text)]), false, text);
  }
  assert.equal(hasUnverifiedActionClaim([{ role: 'assistant', content: [{ type: 'toolCall', name: 'read' }] }, claim]), false);
  assert.equal(hasUnverifiedActionClaim([{ role: 'toolResult' }, claim]), false);
  assert.equal(hasUnverifiedActionClaim([claim, assistant('答案是 42')]), false);
  assert.equal(hasUnverifiedActionClaim([assistant('已调用 darwin_subagent', 'error')]), false);
  assert.equal(hasUnverifiedActionClaim([{ role: 'user', content: '已调用 darwin_subagent' }]), false);
});

test('bin serves help, handles the two setup routes, and lists and updates alternatives without a model', t => {
  const { cwd, configPath, stateDir, config } = fixture(t);
  writeFileSync(configPath, JSON.stringify(config));
  const item = recordAlternative({ storePath: defaultHistoryPath({ stateDir }), project: 'example', topic: 'Fixture choice', alternative: 'Use a smaller design' });
  const cli = (...args) => {
    const result = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const help = cli('--help');
  assert.match(help, /--mode auto-edit\|full-auto\|plan  权限模式（默认 auto-edit，可在 config\.json 配置 defaultMode）/);
  assert.match(help, /--thinking off\|minimal\|low\|medium\|high\|xhigh\|max/);
  assert.match(help, /--speed default\|flex\|fast\|ultrafast\|priority/);
  assert.match(cli('setup', '--help'), /darwin agent setup/);
  assert.match(cli('agent', 'setup', '--help'), /darwin agent setup/);
  assert.match(cli('alt', 'list', '--config', configPath), /Fixture choice[\s\S]*Use a smaller design/);
  assert.match(cli('alt', 'reopen', item.id, '--config', configPath), /reopened/);
});

test('native workflows send their prompts and /exec restores execution mode after Plan', { timeout: 5000 }, async t => {
  const { cwd, configPath, config, stateDir } = fixture(t);
  const requests = [];
  const env = { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic' };
  const projectFile = join(cwd, 'blocked.txt');
  const plan = '\nFixture plan deliverable\n';
  let planPath;
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(parts));
    requests.push(messages);
    const last = messages.at(-1);
    const writing = last.role === 'user' && JSON.stringify(last.content).includes('Prepare fixture plan');
    const tools = [[planPath, plan], [projectFile, 'not allowed']].map(([path, content], index) => ({
      index, id: `plan_write_${index}`, type: 'function', function: { name: 'write', arguments: JSON.stringify({ path, content }) },
    }));
    const delta = writing ? { role: 'assistant', tool_calls: tools } : { role: 'assistant', content: `Fixture reply ${requests.length}` };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [chunk, finish_reason] of [[delta, null], [{}, writing ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta: chunk, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  config.defaultModel = 'fixture/fixture';
  config.modelProviders = { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'FIXTURE_KEY',
    models: [{ id: 'fixture' }] } };
  writeFileSync(configPath, JSON.stringify(config));

  const active = await createDarwinSession({ cwd, config, stateDir, env, mode: 'plan' });
  const resumeId = active.session.sessionId;
  try {
    planPath = active.planPath;
    assert.equal(planPath, join(stateDir, 'cli-plans', `${resumeId}.md`));
    await active.session.prompt('Start fixture');
    assert.match(requests[0][0].content, /当前处于 Plan 规划模式：[\s\S]*垂直切片[\s\S]*verify 精确验证命令/);
    assert.ok(requests[0][0].content.includes(planPath));
    assert.equal(existsSync(planPath), false);
  } finally { await active.dispose(); }

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 210;
  output.rows = 40;
  const ready = visible(output, /Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, env, resumeId, mode: 'full-auto' });
  async function command(text, pattern) {
    const reply = visible(output, pattern);
    const idle = visible(output, /Shift\+Tab mode/);
    input.write(text + '\r');
    const frame = await reply;
    await idle;
    return frame;
  }
  try {
    await ready;
    assert.ok((await command('/plan path', /cli-plans\/[\da-f-]+\.md/)).includes(planPath));
    assert.ok((await command('/plan show', /No plan file created in this session yet/)).includes(planPath));
    assert.equal(requests.length, 1);
    assert.ok((await command('/plan', /Entered Plan mode, plan file: /)).includes(planPath));
    await command('Prepare fixture plan', /Fixture reply 3/);
    assert.equal(readFileSync(planPath, 'utf8'), plan);
    assert.equal(existsSync(projectFile), false);
    assert.match(JSON.stringify(requests[2].filter(message => message.role === 'tool')), /仅允许写入计划文件/);
    assert.ok((await command('/plan show', /Fixture plan deliverable/)).includes(`Plan file: ${planPath}`));
    const execNotice = visible(output, /Exited Plan mode, switched to full-auto, executing plan: /);
    await command('/exec', /Fixture reply 4/);
    assert.ok((await execNotice).includes(planPath));
    assert.ok(requests[3][0].content.includes(`本会话已有计划文件：${planPath}（可直接 read 核对或使用 /exec 按计划执行）。`));
    assert.match(requests[3][0].content, /权限模式：full-auto/);
    assert.doesNotMatch(requests[3][0].content, /当前处于 Plan 规划模式/);
    const sent = JSON.stringify(requests[3].at(-1).content);
    assert.ok(sent.includes(planPath));
    assert.match(sent, /darwin_subagent/);
    assert.ok((await command('/plan on', /Entered Plan mode, plan file: /)).includes(planPath));
    assert.ok((await command('/plan off', /Exited Plan mode \(now full-auto\); plan file: /)).includes(planPath));

    for (const [name, request, builder] of [
      ['/clarify', 'Clarify the contract', clarifyPrompt],
      ['/split', 'Split the work', splitPrompt],
      ['/spec', 'Specify the interface', specPrompt],
    ]) {
      const count = requests.length;
      await command(`${name} `, new RegExp(`Usage: ${name} <`));
      assert.equal(requests.length, count);
      await command(`${name} ${request}`, new RegExp(`Fixture reply ${count + 1}`));
      assert.ok(JSON.stringify(requests.at(-1).at(-1).content).includes(JSON.stringify(builder(request)).slice(1, -1)));
    }
  } finally {
    input.end();
    await done;
  }
});

test('malformed OpenAI SSE uses Pi retry policy without replaying tools', { timeout: 10_000 }, async t => {
  const { cwd, dir, config, stateDir } = fixture(t);
  const piDir = join(dir, 'pi');
  mkdirSync(piDir);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = piDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  const requests = [];
  let replies;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(replies.shift() ?? 'data: {"type":"error","code":"unexpected","message":"extra request"}\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  config.magpieDefaultModel = { provider: 'magpie', id: 'fixture' };
  config.magpieProviders = { magpie: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    models: [{ id: 'fixture', api: 'openai-responses' }] } };
  const frame = event => 'data: ' + JSON.stringify(event) + '\n\n';
  const call = (index, name, args) => frame({ type: 'response.output_item.done', output_index: index,
    item: { type: 'function_call', id: 'fc_' + index, call_id: 'call_' + index, name, arguments: JSON.stringify(args) } });
  const complete = frame({ type: 'response.completed', response: { status: 'completed' } });
  const broken = call(1, 'write', { path: 'unsafe.txt', content: 'discard me' }) + call(2, 'ls', { path: '.' })
    + 'data: {"type":\n\n';
  async function run({ cancel, ...retry }, ...responses) {
    requests.length = 0;
    replies = responses;
    writeFileSync(join(piDir, 'settings.json'), JSON.stringify({ retry: { baseDelayMs: 1, maxRetries: 1, ...retry } }));
    const tools = [], retries = [];
    const active = await createDarwinSession({ cwd, config, stateDir, onEvent(event) {
      if (event.type === 'tool_execution_start') tools.push(event.toolName);
      if (event.type === 'auto_retry_start') {
        retries.push(event.attempt);
        if (cancel) setImmediate(() => active.session.abort());
      }
    } });
    try {
      await active.session.prompt('Read fixture.txt');
      assert.equal(existsSync(join(cwd, 'unsafe.txt')), false);
      return { tools, retries, last: active.session.messages.at(-1), trace: formatTraceDisplay(active.tracePath) };
    } finally { await active.dispose(); }
  }
  writeFileSync(join(cwd, 'fixture.txt'), 'successful read');
  const success = await run({ enabled: true }, call(0, 'read', { path: 'fixture.txt' }) + complete, broken,
    frame({ type: 'response.output_item.done', output_index: 0,
      item: { type: 'message', id: 'msg_1', content: [{ type: 'output_text', text: 'Recovered' }] } }) + complete);
  assert.equal(success.last.stopReason, 'stop', success.last.errorMessage);
  assert.equal(success.last.content[0].text, 'Recovered');
  assert.deepEqual(success.tools, ['read']);
  assert.deepEqual(success.retries, [1]);
  assert.equal(requests.length, 3);
  assert.match(JSON.stringify(requests[1].input), /successful read/);
  assert.deepEqual(requests[2].input, requests[1].input);
  assert.match(success.trace, /malformed server-sent event JSON/);

  for (const enabled of [true, false]) {
    const failed = await run({ enabled }, broken, broken);
    assert.equal(requests.length, enabled ? 2 : 1);
    assert.deepEqual(failed.tools, []);
    assert.equal(failed.last.stopReason, 'error');
    assert.match(failed.last.errorMessage, /malformed server-sent event JSON/);
    assert.ok(!failed.last.content.some(block => block.type === 'toolCall'));
  }
  const denied = await run({ enabled: true }, frame({ type: 'error', code: 'invalid_request', message: 'denied' }));
  assert.equal(requests.length, 1);
  assert.match(denied.last.errorMessage, /denied/);

  const cancelled = await run({ enabled: true, cancel: true, baseDelayMs: 2000 }, broken);
  assert.deepEqual(cancelled.retries, [1]);
  assert.equal(requests.length, 1);

  config.magpieProviders.magpie.models[0].api = 'openai-completions';
  const chat = await run({ enabled: true }, 'data: {\n\n',
    frame({ choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n');
  assert.deepEqual(chat.retries, [1]);
  assert.equal(chat.last.stopReason, 'stop', chat.last.errorMessage);
});

test('formats trace responses, assistant diagnostics and abort events', t => {
  const { dir } = fixture(t);
  const path = join(dir, 'trace.jsonl');
  assert.equal(formatTraceDisplay(path), `当前会话尚未记录调用日志（日志路径：${path}）。`);
  const assistant = { type: 'assistant_turn', model: 'fixture', stopReason: 'toolUse', toolCallCount: 1, toolNames: ['read'], textLength: 0 };
  const events = [
    { type: 'provider_response', provider: 'fixture', model: 'fixture', status: 429, retryAfter: '4' },
    { ...assistant, rawStopReason: 'tool_calls', diagnostics: ['stream: invalid chunk', 'retry'] },
    { ...assistant, stopReason: 'stop', rawStopReason: 'stop', toolCallCount: 0, toolNames: [] },
    { type: 'diagnostic', level: 'error', message: 'Fixture startup error' },
    { type: 'turn_aborted' },
  ];
  writeFileSync(path, events.map(event => JSON.stringify({ ts: '2026-03-09T08:05:00.000Z', view: 'main', ...event })).join('\n') + '\n');
  const trace = formatTraceDisplay(path);
  assert.match(trace, /\[响应\] fixture\/fixture · HTTP 429 · retry-after=4/);
  assert.match(trace, /stop=toolUse \(tool_calls\)[^\n]* · 诊断=stream: invalid chunk; retry/);
  assert.match(trace, /stop=stop · 工具调用=0 次/);
  assert.match(trace, /\[诊断\/error\] Fixture startup error/);
  assert.match(trace, /\[中断\] 本轮已中止/);
});

test('traces retries, tool calls and Plan blocks, and shows SDK and tool-free claim warnings in TUI', { timeout: 5000 }, async t => {
  const { cwd, dir, configPath, config, stateDir } = fixture(t);
  const piDir = join(dir, 'pi');
  mkdirSync(piDir);
  writeFileSync(join(piDir, 'settings.json'), JSON.stringify({ retry: { provider: { maxRetries: 1 } } }));
  writeFileSync(join(piDir, 'models.json'), '{');
  const oldPiDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = piDir;
  t.after(() => {
    if (oldPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldPiDir;
  });
  const providerKey = 'fixture-provider-value';
  const password = 'fixture-password-value';
  const token = 'fixture-bearer-value';
  const env = { TERM: 'xterm', NO_COLOR: '1', FIXTURE_AUTH: providerKey };
  const requestHeld = Promise.withResolvers();
  const releaseReply = Promise.withResolvers();
  let requests = 0;
  let rateLimited = false;
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* Drain the request before replying. */ }
    if (!rateLimited) {
      rateLimited = true;
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0', 'X-Fixture-Key': providerKey });
      res.end(JSON.stringify({ error: { message: 'Try again' } }));
      return;
    }
    const index = requests++;
    if (index === 4) {
      requestHeld.resolve();
      await releaseReply.promise;
    }
    const tool = index === 0 || index === 4 ? { name: 'read', arguments: JSON.stringify({ path: 'fixture.txt' }) }
      : index === 2 ? { name: 'write', arguments: JSON.stringify({ path: 'blocked.txt', content: `password=${password}` }) }
        : undefined;
    const answer = index === 5 ? '已读取完成' : index === 6 ? '已调用 darwin_subagent 派发任务' : 'Trace reply';
    const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${index}`, type: 'function', function: tool }] }
      : { role: 'assistant', content: answer };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [chunk, finish_reason] of [[delta, null], [{}, tool ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta: chunk, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  config.defaultModel = 'fixture/fixture';
  config.modelProviders = { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'FIXTURE_AUTH',
    models: [{ id: 'fixture' }] } };
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(join(cwd, 'fixture.txt'), `Readable fixture\n${providerKey}\nBearer ${token}`);

  let nativeToolDuration;
  const active = await createDarwinSession({ cwd, config, stateDir, env, mode: 'plan', speed: 'fast', onEvent(event) {
    if (event.type === 'tool_execution_end' && event.toolName === 'read') nativeToolDuration = event.durationMs;
  } });
  t.after(() => active.dispose());
  const { tracePath } = active;
  assert.equal(tracePath, join(stateDir, 'cli-logs', `${active.session.sessionId}.jsonl`));
  assert.ok(Array.isArray(active.diagnostics));
  assert.ok(active.diagnostics.some(d => d.type === 'warning' && d.message.includes('models.json error:')));
  assert.match(formatTraceDisplay(tracePath), /\[诊断\/warning\] models\.json error:/);
  await active.session.prompt('Read the fixture');
  await active.session.prompt('Attempt a write');

  const ndjson = readFileSync(tracePath, 'utf8');
  for (const secret of [providerKey, password, token]) assert.ok(!ndjson.includes(secret));
  const events = ndjson.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.ok(events.every(event => Number.isFinite(Date.parse(event.ts)) && event.view === 'main'));
  const request = events.find(event => event.type === 'provider_request');
  assert.equal(request.provider, 'fixture');
  assert.equal(request.model, 'fixture');
  assert.equal(request.serviceTier, 'fast');
  assert.ok(request.toolCount > 0);
  const responses = events.filter(event => event.type === 'provider_response');
  assert.deepEqual(responses.map(({ status }) => status), [429, 200, 200, 200, 200]);
  assert.equal(responses[0].retryAfter, '0');
  assert.match(formatTraceDisplay(tracePath), /\[响应\] fixture\/fixture · HTTP 429 · retry-after=0[\s\S]*\[响应\] fixture\/fixture · HTTP 200/);
  assert.match(events.find(event => event.type === 'tool_start' && event.toolName === 'read').argsPreview, /fixture\.txt/);
  const end = events.find(event => event.type === 'tool_end' && event.toolName === 'read');
  assert.equal(end.isError, false);
  assert.ok(Number.isInteger(end.durationMs) && end.durationMs >= 0);
  assert.equal(end.durationMs, Math.round(nativeToolDuration));
  assert.match(end.resultPreview, /Readable fixture[\s\S]*\[redacted\]/);
  assert.deepEqual(events.filter(event => event.type === 'assistant_turn').map(({ toolCallCount, toolNames, textLength }) =>
    [toolCallCount, toolNames, textLength]), [[1, ['read'], 0], [0, [], 11], [1, ['write'], 0], [0, [], 11]]);
  assert.equal(events.find(event => event.type === 'assistant_turn').rawStopReason, 'tool_calls');
  assert.match(formatTraceDisplay(tracePath), /stop=toolUse \(tool_calls\)/);
  const guards = events.filter(event => event.type === 'tool_guard');
  assert.equal(guards.length, 1);
  assert.equal(guards[0].toolName, 'write');
  assert.equal(guards[0].blocked, true);
  assert.match(guards[0].reason, /Plan 规划模式，仅允许写入计划文件/);
  assert.equal(existsSync(join(cwd, 'blocked.txt')), false);
  assert.match(formatTraceDisplay(tracePath), /日志路径：[\s\S]*\[调工具\] read[\s\S]*\[拦截\] write[\s\S]*工具调用=0 次/);
  assert.equal(formatTraceDisplay(tracePath, { limit: 1 }).split('\n').length, 2);

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 180;
  output.rows = 40;
  const ready = visible(output, /Resumed session/);
  const sdkWarning = /⚠ models\.json error:/;
  const startupWarning = visible(output, sdkWarning);
  const done = runDarwinCli({ cwd, configPath, input, output, env, resumeId: active.session.sessionId });
  try {
    await ready;
    await startupWarning;
    const pathShown = visible(output, new RegExp(`${active.session.sessionId}\\.jsonl`));
    input.write('/trace path\r');
    assert.ok((await pathShown).includes(tracePath));
    const invalid = visible(output, /Usage: \/trace/);
    input.write('/trace 101\r');
    await invalid;
    input.write('Hold a model request\r');
    await requestHeld.promise;
    const shown = visible(output, /工具调用=0 次/);
    input.write('/trace 20\r');
    const frame = await shown;
    assert.ok(frame.includes(tracePath));
    assert.match(frame, /\[调工具\] read/);

    const warning = /⚠ No tool was called in this turn\. Use \/trace for details\./;
    const readReply = visible(output, /已读取完成/);
    const idle = visible(output, /Shift\+Tab mode/);
    releaseReply.resolve();
    await readReply;
    await idle;
    const readScreen = visible(output, /\x1b\[2J/);
    output.rows++;
    output.emit('resize');
    assert.doesNotMatch(await readScreen, warning);
    const readEvents = readFileSync(tracePath, 'utf8').trimEnd().split('\n').slice(events.length).map(line => JSON.parse(line));
    assert.ok(readEvents.some(event => event.type === 'tool_end' && event.toolName === 'read' && !event.isError));

    const claim = visible(output, /已调用 darwin_subagent 派发任务/);
    const warned = visible(output, warning);
    const idleAfterClaim = visible(output, /Shift\+Tab mode/);
    input.write('Dispatch a fixture task\r');
    await claim;
    await warned;
    await idleAfterClaim;
    const refreshedWarning = visible(output, sdkWarning);
    input.write('/clear\r');
    await refreshedWarning;
  } finally {
    releaseReply.resolve();
    input.end();
    await done;
  }
});

test('real Pi streams and resumes piped sessions, and uses TUI pickers, thinking and in-place tool rows', { timeout: 15_000 }, async t => {
  const { cwd, dir, configPath, stateDir, config } = fixture(t);
  const requests = [];
  const path = `blocked-${'x'.repeat(60)}.txt`;
  const file = join(cwd, path);
  const outputCommand = "printf 'compile started\\n'; for i in {1..120}; do [ -f resume-command ] && break; sleep 0.05; done; printf '  warning detail\\ncompile complete\\n'";
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const data = JSON.parse(Buffer.concat(parts));
    requests.push({ url: req.url, auth: req.headers.authorization, data });
    const last = data.messages.at(-1);
    const tuiRun = last.role === 'user' && JSON.stringify(last.content).includes('TUI tool fixture');
    const outputRun = last.role === 'user' && JSON.stringify(last.content).includes('TUI output fixture');
    const tools = [
      { index: 0, id: 'call_read', type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: 'DARWIN.md' }) } },
      { index: 1, id: 'call_change', type: 'function', function: tuiRun
        ? { name: 'bash', arguments: JSON.stringify({ command: 'touch needs-approval.txt' }) }
        : { name: 'write', arguments: JSON.stringify({ path, content: 'blocked' }) } },
    ];
    const first = requests.length === 1 || tuiRun || outputRun;
    const calls = outputRun ? [{ index: 0, id: 'call_output', type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command: outputCommand }) } }] : tools;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finish_reason] of [
      ...(tuiRun ? [[{ role: 'assistant', reasoning_content: 'Fixture private reasoning' }, null]] : []),
      [first ? { role: 'assistant', tool_calls: calls } : { role: 'assistant', content: 'SDK stream' }, null],
      [{}, first ? 'tool_calls' : 'stop'],
    ]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  config.defaultModel = { provider: 'fixture', id: 'fixture' };
  config.modelProviders = { fixture: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'FIXTURE_KEY', models: [{ id: 'fixture' }, { id: 'other' }],
  } };
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(join(cwd, 'DARWIN.md'), 'Injected real SDK instructions');
  const env = { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: join(dir, 'pi'), PI_OFFLINE: '1', FIXTURE_KEY: 'synthetic-pi' };
  async function cli(args, stdin = '') {
    const child = spawn(process.execPath, [bin, '--config', configPath, ...args], { cwd, env });
    t.after(() => child.kill());
    child.stdin.end(stdin);
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const [code] = await once(child, 'close');
    return { code, stdout, stderr };
  }
  const result = await cli(['--mode', 'plan'], 'Run the fixture');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'SDK stream');
  const lines = result.stderr.split('\n');
  const shortened = `blocked-${'x'.repeat(51)}…`;
  for (const [tool, summary, status] of [['read', 'DARWIN.md', '✓'], ['write', shortened, '✗']]) {
    const start = lines.indexOf(`▶ ${tool}  ${summary}`);
    assert.notEqual(start, -1, result.stderr);
    assert.ok(lines.indexOf(`${status} ${tool}  ${summary}`) > start, result.stderr);
  }
  assert.equal(existsSync(file), false);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].auth, 'Bearer synthetic-pi');
  assert.equal(Object.hasOwn(requests[0].data, 'reasoning_effort'), false);
  assert.equal(Object.hasOwn(requests[0].data, 'service_tier'), false);
  assert.match(requests[0].data.messages[0].content, /Injected real SDK instructions/);
  assert.match(requests[0].data.messages[0].content, /Darwin（达尔文）/);
  assert.match(requests[0].data.messages[0].content, /当前模型：fixture\/fixture/);
  assert.doesNotMatch(requests[0].data.messages[0].content, /operating inside pi|Pi documentation/i);
  assert.match(JSON.stringify(requests[1].data.messages), /当前为 Plan 规划模式，仅允许写入计划文件/);
  const sessions = await SessionManager.list(cwd, join(stateDir, 'cli-sessions'));
  assert.equal(sessions.length, 1);
  for (const [resume, model] of [[['-c'], 'fixture'], [['--resume', sessions[0].id, '--model', 'fixture/other'], 'other']]) {
    const next = await cli([...resume, '-p', 'Continue fixture']);
    assert.equal(next.code, 0, next.stderr);
    assert.equal(next.stdout, 'SDK stream');
    assert.equal(requests.at(-1).data.model, model);
    assert.match(JSON.stringify(requests.at(-1).data.messages), /Run the fixture/);
  }
  assert.equal((await SessionManager.list(cwd, join(stateDir, 'cli-sessions'))).length, 1);

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 220;
  output.rows = 32;
  t.after(() => input.end());
  const ready = visible(output, /Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, env: { ...env, TERM: 'xterm', NO_COLOR: '1' } });
  await ready;
  const resumeMenu = visible(output, /Resume session \(1\)[\s\S]*Run the fixture/);
  input.write('/resume\r');
  const menu = await resumeMenu;
  assert.match(menu, /Today \d{2}:\d{2} · \d+ msgs/);
  assert.ok(menu.includes(shortSessionId(sessions[0].id)));
  let replayLog = '';
  const capture = chunk => { replayLog += chunk.toString(); };
  output.on('data', capture);
  const resumed = visible(output, /Resumed session/);
  input.write('\r');
  const resumedScreen = await resumed;
  const resumedComposer = visible(output, /Shift\+Tab mode/);
  output.off('data', capture);
  assert.ok(resumedScreen.includes(sessions[0].id));
  assert.match(replayLog, /Run the fixture[\s\S]*SDK stream[\s\S]*Resumed session/);
  await resumedComposer;

  const thinking = visible(output, /Thinking…/);
  const approval = visible(output, /Allow bash\?/);
  input.write('TUI tool fixture\r');
  assert.doesNotMatch(await thinking, /Fixture private reasoning/);
  const card = await approval;
  assert.match(card, /Allow once[\s\S]*Allow for this session[\s\S]*Do not ask again for bash[\s\S]*Decline/);
  assert.match(card, /touch needs-approval\.txt/);
  const answer = visible(output, /SDK stream/);
  const compose = visible(output, /Shift\+Tab mode/);
  input.write('n');
  await answer;
  await compose;
  assert.equal(existsSync(join(cwd, 'needs-approval.txt')), false);
  const repaint = visible(output, /✗ Ran 1 command \(touch needs-approval\.txt/);
  output.rows++;
  output.emit('resize');
  const finalFrame = await repaint;
  assert.equal([...finalFrame.matchAll(/touch needs-approval\.txt/g)].length, 1);
  assert.match(finalFrame, /● Explored 1 file \(DARWIN\.md\)/);
  assert.match(finalFrame, /用户取消了该操作。/);
  assert.match(finalFrame, /▸ Thought for /);
  assert.doesNotMatch(finalFrame, /Thinking…|Fixture private reasoning/);
  const expandedReasoning = visible(output, /Fixture private reasoning/);
  input.write('\x0f');
  const expandedFrame = await expandedReasoning;
  assert.match(expandedFrame, /✓ read  DARWIN\.md/);
  assert.match(expandedFrame, /✗ bash  touch needs-approval\.txt[\s\S]*└ 用户取消了该操作。/);
  assert.match(expandedFrame, /▾ Thought for [\s\S]*│ Fixture private reasoning/);
  const foldedBack = visible(output, /▸ Thought for /);
  input.write('\x0f');
  await foldedBack;

  const cleared = visible(output, /Started new session/);
  const clearedIdle = visible(output, /Shift\+Tab mode/);
  input.write('/clear\r');
  await cleared;
  await clearedIdle;
  const outputApproval = visible(output, /Allow bash\?/);
  input.write('TUI output fixture\r');
  await outputApproval;
  const running = visible(output, /\[\d{2}:\d{2}:\d{2}\] printf 'compile started\\n';[^\x1b]*  running\x1b\[K/);
  input.write('y');
  await running;
  const commandView = visible(output, /Darwin · Cmd: /);
  const partial = visible(output, / {2}compile started\x1b\[K/);
  input.write('\x07\x1b[B\r');
  assert.ok((await commandView).includes(`$ ${outputCommand}`));
  await partial;
  const requestCount = requests.length;
  const readOnly = visible(output, /Command output view is read-only/);
  input.write('Do not send this\r');
  await readOnly;
  assert.equal(requests.length, requestCount);

  const commandComplete = visible(output, /✓ Command done · \d+\.\ds/);
  const outputIdle = visible(output, /Shift\+Tab mode/);
  writeFileSync(join(cwd, 'resume-command'), '');
  await commandComplete;
  await outputIdle;
  const commandRepaint = visible(output, /\x1b\[2J/);
  output.rows++;
  output.emit('resize');
  const commandScreen = await commandRepaint;
  assert.equal([...commandScreen.matchAll(/ {2}compile started\x1b\[K/g)].length, 1);
  assert.match(commandScreen, / {2}compile complete\x1b\[K/);
  const idleReadOnly = visible(output, /Command output view is read-only/);
  input.write('Still read-only\r');
  await idleReadOnly;
  const selecting = visible(output, /↑\/↓ select view · Enter switch · Esc cancel/);
  input.write('\x1b');
  await selecting;
  const mainView = visible(output, /❯ TUI output fixture/);
  input.write('\x1b[A\r');
  await mainView;
  const outputRepaint = visible(output, /\x1b\[2J/);
  output.rows++;
  output.emit('resize');
  const outputFrame = await outputRepaint;
  assert.ok(outputFrame.includes(outputCommand));
  assert.match(outputFrame, /✓ \[\d{2}:\d{2}:\d{2}\] printf [^\x1b]*→ +compile complete \(3 lines\) +\d+\.\ds/);
  assert.match(outputFrame, /● Ran 1 command \(printf /);
  const expanded = visible(output, / {8}warning detail\x1b\[K/);
  input.write('\x0f');
  const details = await expanded;
  assert.ok(details.includes(`$ ${outputCommand}`));
  assert.match(details, /└ compile complete \(3 lines\)/);
  assert.match(details, / {6}compile started[\s\S]* {8}warning detail[\s\S]* {6}compile complete/);
  assert.doesNotMatch(details, /"content"|"type": "text"/);
  input.write('\x04');
  await done;

  const tuned = await cli(['--thinking', 'xhigh', '--speed', 'ultrafast', '-p', 'Use requested tiers']);
  assert.equal(tuned.code, 0, tuned.stderr);
  assert.equal(tuned.stdout, 'SDK stream');
  assert.equal(requests.at(-1).data.reasoning_effort, 'xhigh');
  assert.equal(requests.at(-1).data.service_tier, 'ultrafast');
});

test('TUI integrates persistent subagent sessions', { timeout: 10_000 }, async t => {
  const { cwd, configPath, config } = fixture(t);
  const release = { alpha: Promise.withResolvers(), alphaResult: Promise.withResolvers(), beta: Promise.withResolvers() };
  const requests = { main: [], 'Scout-A': [], 'Scout-B': [] };
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(parts));
    const role = /角色：(Scout-[AB])/.exec(messages[0].content)?.[1] ?? 'main';
    const count = requests[role].push(messages);
    const last = JSON.stringify(messages.at(-1).content);
    let tool, answer;
    if (role === 'Scout-A') {
      if (count === 1) {
        await release.alpha.promise;
        tool = { name: 'notify_main', arguments: JSON.stringify({ message: 'Alpha found a dependency' }) };
      } else if (count === 2) {
        await release.alphaResult.promise;
        answer = 'Alpha isolated result';
      } else answer = 'Alpha follow-up result';
    } else if (role === 'Scout-B') {
      await release.beta.promise;
      answer = 'Beta isolated result';
    } else if (count === 1) {
      tool = { name: 'darwin_subagent', arguments: JSON.stringify({ background: true, tasks: [
        { role: 'Scout-A', task: 'Inspect alpha' }, { role: 'Scout-B', task: 'Inspect beta' },
      ] }) };
    } else if (last.includes('Alpha found a dependency')) answer = 'Main received alpha progress';
    else if (last.includes('Alpha isolated result')) answer = 'Main received alpha completion';
    else if (last.includes('Beta isolated result')) answer = 'Main received beta completion';
    else if (last.includes('Back in main')) answer = 'Main follow-up reply';
    else answer = 'Main launched workers';

    const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: tool }] }
      : { role: 'assistant', content: answer };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [chunk, finish_reason] of [[delta, null], [{}, tool ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta: chunk, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  config.defaultModel = 'fixture/fixture';
  config.modelProviders = { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'FIXTURE_KEY',
    models: [{ id: 'fixture' }] } };
  writeFileSync(configPath, JSON.stringify(config));
  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 140;
  output.rows = 40;
  const ready = visible(output, /Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, env: { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic' } });
  async function screen() {
    const frame = visible(output, /\x1b\[2J/);
    output.rows++;
    output.emit('resize');
    return frame;
  }
  try {
    await ready;
    await t.test('background agents appear in the footer and wake main for reports and results', async () => {
      const launched = visible(output, /Main launched workers/);
      const composer = visible(output, /Shift\+Tab mode/);
      input.write('Start background work\r');
      await launched;
      await composer;
      const running = await screen();
      assert.match(running, /Ctrl\+G agents[\s\S]*Scout-A[\s\S]*Scout-B/);

      const progress = visible(output, /\[Agent Scout-A \(sub-1\)\] Alpha found a dependency/);
      const progressReply = visible(output, /Main received alpha progress/);
      const progressIdle = visible(output, /Shift\+Tab mode/);
      release.alpha.resolve();
      await progress;
      await progressReply;
      await progressIdle;
      assert.match(JSON.stringify(requests.main.at(-1).at(-1).content), /来自子代理 Scout-A[\s\S]*Alpha found a dependency/);

      for (const [role, releaseResult, answer] of [
        ['Scout-A', release.alphaResult, /Main received alpha completion/],
        ['Scout-B', release.beta, /Main received beta completion/],
      ]) {
        const completion = visible(output, new RegExp(`✓ Agent "${role}" done`));
        const reply = visible(output, answer);
        const idle = visible(output, /Shift\+Tab mode/);
        releaseResult.resolve();
        await completion;
        await reply;
        await idle;
        assert.match(JSON.stringify(requests.main.at(-1).at(-1).content), new RegExp(`子代理 ${role} .*已完成`));
      }
    });

    await t.test('switching views keeps transcripts separate and follow-ups go to the selected agent', async () => {
      const alpha = visible(output, /Darwin · Agent: Scout-A/);
      input.write('\x07\x1b[B\r');
      await alpha;
      const child = await screen();
      assert.match(child, /Inspect alpha[\s\S]*\[Notify main\] Alpha found a dependency[\s\S]*Alpha isolated result/);
      assert.doesNotMatch(child, /Main launched workers|Beta isolated result/);

      const mainCount = requests.main.length;
      const continued = visible(output, /Alpha follow-up result/);
      input.write('Continue alpha only\r');
      await continued;
      const followup = await screen();
      assert.equal([...followup.matchAll(/❯ Continue alpha only/g)].length, 1);
      const last = requests['Scout-A'].at(-1);
      assert.match(JSON.stringify(last), /Inspect alpha[\s\S]*Alpha isolated result[\s\S]*Continue alpha only/);
      assert.equal(requests['Scout-B'].length, 1);

      const back = visible(output, /Main launched workers/);
      input.write('/agents main\r');
      await back;
      await visible(output, /Shift\+Tab mode/);
      const main = await screen();
      assert.doesNotMatch(main, /Continue alpha only|Alpha follow-up result/);
      const mainReply = visible(output, /Main follow-up reply/);
      input.write('Back in main\r');
      await mainReply;
      assert.equal(requests.main.length, mainCount + 1);
      assert.doesNotMatch(JSON.stringify(requests.main.at(-1)), /Continue alpha only/);
    });
  } finally {
    input.end();
    for (const gate of Object.values(release)) gate.resolve();
    await done;
  }
});

test('read-only child transcripts persist separately and resume with their original context', { timeout: 5000 }, async t => {
  const { cwd, stateDir, configPath, config } = fixture(t);
  const childRequests = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(parts));
    const child = messages[0].content.includes('角色：Archivist');
    const spawn = !child && messages.at(-1).role === 'user';
    const delta = spawn ? { role: 'assistant', tool_calls: [{ index: 0, id: 'save_child', type: 'function', function: {
      name: 'darwin_subagent', arguments: JSON.stringify({ role: 'Archivist', task: 'Investigate saved data' }),
    } }] } : { role: 'assistant', content: child
      ? childRequests.push(messages) === 1 ? 'Original child findings' : 'Child follow-up reply'
      : 'Main received the findings' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [chunk, finish_reason] of [[delta, null], [{}, spawn ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta: chunk, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  config.defaultModel = 'fixture/fixture';
  config.modelProviders = { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'FIXTURE_KEY',
    models: [{ id: 'fixture' }] } };
  writeFileSync(configPath, JSON.stringify(config));
  const env = { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic' };
  const first = await createDarwinSession({ cwd, stateDir, config, env });
  const sid = first.session.sessionId;
  let agent;
  try {
    await first.session.prompt('Delegate the archive lookup');
    assert.equal(first.session.getLastAssistantText(), 'Main received the findings');
    [agent] = first.subagents.list();
    assert.equal(agent.role, 'Archivist');
    assert.equal(agent.mode, 'read');
    assert.equal(agent.lastOutput, 'Original child findings');
    assert.equal(dirname(agent.sessionFile), join(stateDir, 'cli-subagents', sid));
    assert.ok(existsSync(agent.sessionFile));
  } finally { await first.dispose(); }

  const sessions = await SessionManager.list(cwd, join(stateDir, 'cli-sessions'));
  assert.deepEqual(sessions.map(session => session.id), [sid]);
  const manifest = JSON.parse(readFileSync(join(stateDir, 'cli-subagents', `${sid}.json`), 'utf8'));
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].sessionFile, agent.sessionFile);
  assert.equal(manifest[0].lastOutput, agent.lastOutput);

  const resumed = await createDarwinSession({ cwd, stateDir, config, env, resumeId: sid });
  try {
    assert.deepEqual(resumed.subagents.list(), [agent]);
    assert.equal(childRequests.length, 1);
    const continued = await resumed.subagents.send(agent.id, 'Follow up', { wait: true });
    assert.equal(continued.sessionFile, agent.sessionFile);
    assert.equal(continued.lastOutput, 'Child follow-up reply');
    assert.equal(childRequests.length, 2);
    assert.match(JSON.stringify(childRequests[1]), /Investigate saved data[\s\S]*Original child findings[\s\S]*Follow up/);
  } finally { await resumed.dispose(); }

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 140;
  output.rows = 32;
  const ready = visible(output, /Shift\+Tab mode/);
  const startup = visible(output, /Resumed session/);
  const done = runDarwinCli({ cwd, configPath, input, output, env, continueLast: true });
  try {
    assert.ok((await startup).includes(sid));
    await ready;
    const replayed = visible(output, /Child follow-up reply/);
    input.write(`/agents ${agent.id}\r`);
    assert.match(await replayed, /Darwin · Agent: Archivist[\s\S]*Investigate saved data[\s\S]*Original child findings[\s\S]*Follow up/);
    assert.equal(childRequests.length, 2);
  } finally {
    input.end();
    await done;
  }
});

test('CLI integrates external subagent profiles and existing sessions', { timeout: 10_000 }, async t => {
  const { cwd, configPath, config } = fixture(t);
  const requests = [];
  const sessions = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(parts));
    requests.push(messages);
    const user = JSON.stringify(messages.findLast(message => message.role === 'user').content);
    const spawn = user.includes('Spawn profile fixture');
    const args = spawn ? { agent: 'codex', profile: 'codex-sol', tasks: [{ task: 'Inspect fixture', reasoningEffort: 'high' }] }
      : { action: 'connect', agent: 'codex', sessionId: 'ext-uuid-1', message: 'ping' };
    const callTool = messages.at(-1).role === 'user';
    const delta = callTool ? { role: 'assistant', tool_calls: [{ index: 0, id: `external_${requests.length}`, type: 'function',
      function: { name: 'darwin_subagent', arguments: JSON.stringify(args) } }] }
      : { role: 'assistant', content: spawn ? 'Main received spawn result' : 'Main received connect reply' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [chunk, finish_reason] of [[delta, null], [{}, callTool ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta: chunk, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  config.defaultModel = 'fixture/fixture';
  config.modelProviders = { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'FIXTURE_KEY',
    models: [{ id: 'fixture' }] } };
  config.subagentProfiles = { 'codex-sol': { agent: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'xhigh',
    serviceTier: 'ultrafast', mode: 'write' } };
  config.codexBin = '/fixture/bin/codex';
  writeFileSync(configPath, JSON.stringify(config));

  function externalAgentFactory(options) {
    const prompts = [];
    sessions.push({ options, prompts });
    let sessionId = options.sessionId;
    let answer = '';
    return {
      async prompt(text) {
        prompts.push(text);
        sessionId ??= 'ext-spawned';
        answer = `External reply ${sessionId}: ${text}`;
        options.onEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: answer } });
        options.onEvent({ type: 'message_end', message: { role: 'assistant' } });
      },
      get sessionId() { return sessionId; },
      isStreaming: false,
      getLastAssistantText: () => answer,
      dispose() {},
    };
  }
  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 140;
  output.rows = 40;
  const ready = visible(output, /Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, externalAgentFactory,
    env: { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic' } });
  try {
    await ready;
    await t.test('batch spawn inherits the external profile, respects task overrides and requires approval', async () => {
      const approval = visible(output, /Allow darwin_subagent\?/);
      const reply = visible(output, /Main received spawn result/);
      const idle = visible(output, /Shift\+Tab mode/);
      input.write('Spawn profile fixture\r');
      assert.match(await approval, /\(write\) · codex-sol · codex · Inspect fixture/);
      assert.equal(sessions.length, 0);
      input.write('y');
      await reply;
      await idle;
      const { agent, model, reasoningEffort, serviceTier, mode, bin } = sessions[0].options;
      assert.deepEqual({ agent, model, reasoningEffort, serviceTier, mode, bin },
        { ...config.subagentProfiles['codex-sol'], reasoningEffort: 'high', bin: config.codexBin });
      assert.deepEqual(sessions[0].prompts, ['Inspect fixture']);
      assert.match(requests[0][0].content, /codex-sol \(codex · gpt-6\.2-sol · xhigh · ultrafast · write\)/);
      assert.match(requests.at(-1).at(-1).content, /外部会话 ID：`ext-spawned`/);
    });

    await t.test('the connect tool sends a message to the supplied external session and returns its reply', async () => {
      const reply = visible(output, /Main received connect reply/);
      const idle = visible(output, /Shift\+Tab mode/);
      input.write('Tool connect fixture\r');
      await reply;
      await idle;
      const { agent, sessionId, mode } = sessions[1].options;
      assert.deepEqual({ agent, sessionId, mode }, { agent: 'codex', sessionId: 'ext-uuid-1', mode: 'read' });
      assert.deepEqual(sessions[1].prompts, ['ping']);
      assert.match(requests.at(-1).at(-1).content, /sub-2 · ext-uuid-1[\s\S]*External reply ext-uuid-1: ping/);
    });

    await t.test('/connect selects the external view and sends user input only to that session', async () => {
      const attached = visible(output, /Connected codex session \(sub-3 · ext-uuid-2\)/);
      input.write('/connect codex ext-uuid-2\r');
      await attached;
      await visible(output, /Shift\+Tab mode/);
      const frame = visible(output, /\x1b\[2J/);
      output.rows++;
      output.emit('resize');
      assert.match(await frame, /Darwin · Agent: \[codex\] codex \(ext-uuid\)[\s\S]*● \[codex\] codex \(ext-uuid\)/);

      const trace = visible(output, /cli-logs\/[\da-f-]+\.jsonl/);
      input.write('/trace path\r');
      await trace;
      const usage = visible(output, /Usage: \/trace/);
      input.write('/trace 0\r');
      await usage;

      const requestCount = requests.length;
      const reply = visible(output, /External reply ext-uuid-2: TUI follow-up/);
      input.write('TUI follow-up\r');
      await reply;
      assert.equal(sessions[2].options.sessionId, 'ext-uuid-2');
      assert.deepEqual(sessions[2].prompts, ['TUI follow-up']);
      assert.equal(requests.length, requestCount);
    });
  } finally {
    input.end();
    await done;
  }
});

test('TUI runs slash commands between tool rounds and clears a busy session safely', { timeout: 5000 }, async t => {
  const { cwd, configPath, stateDir, config } = fixture(t);
  const requests = [];
  const rounds = Array.from({ length: 2 }, () => ({ requested: Promise.withResolvers(), reply: Promise.withResolvers() }));
  const heldRequest = Promise.withResolvers();
  const interrupted = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const index = requests.push(JSON.parse(Buffer.concat(parts))) - 1;
    if (index === 3) {
      res.once('close', interrupted.resolve);
      heldRequest.resolve();
      return;
    }
    const previous = rounds[index - 1];
    if (previous) {
      previous.requested.resolve();
      await previous.reply.promise;
    }
    const tool = index < rounds.length;
    const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_read_${index}`, type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path: 'fixture.txt' }) } }] }
      : { role: 'assistant', content: 'Tool rounds complete' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [chunk, finish_reason] of [[delta, null], [{}, tool ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta: chunk, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  config.defaultModel = 'fixture/fixture';
  config.modelProviders = { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'FIXTURE_KEY',
    models: [{ id: 'fixture' }] } };
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(join(cwd, 'fixture.txt'), 'Readable fixture');

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 140;
  output.rows = 32;
  const ready = visible(output, /Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, env: { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic' } });
  try {
    await ready;
    input.write('/plan Run two tool rounds\r');
    const composer = visible(output, /Shift\+Tab mode/);
    const completed = visible(output, /Tool rounds complete/);
    const timer = /[\u2800-\u28ff] \d+\.\d+s/;
    for (const [index, round] of rounds.entries()) {
      await round.requested.promise;
      assert.equal(requests.at(-1).messages.at(-1).role, index === 0 ? 'tool' : 'user');
      const repaint = visible(output, /\x1b\[2J/);
      output.rows++;
      output.emit('resize');
      const waiting = await repaint;
      assert.match(waiting, /Thinking…\s+·\s+Esc stop/);
      assert.match(waiting, timer);
      if (index === 0) {
        const speedChanged = visible(output, /fixture\/fixture \(ultrafast\)/);
        input.write('/ultrafast\r');
        await speedChanged;
        const modeChanged = visible(output, /Auto-edit\s+·\s+fixture\/fixture \(ultrafast\)/);
        input.write('/plan off\r');
        await modeChanged;
        const unknown = visible(output, /Unknown command\. Use \/help to list available commands\./);
        input.write('/mode\r');
        await unknown;
        const planning = visible(output, /Plan\s+·\s+fixture\/fixture \(ultrafast\)/);
        input.write('/plan Refine the plan\r');
        await planning;
      } else {
        const picker = visible(output, /Resume session \(1\)/);
        input.write('/resume\r');
        await picker;
      }
      round.reply.resolve();
    }
    await completed;
    input.write('\x1b');
    await composer;
    assert.equal(requests.length, 3);
    assert.equal(requests[2].service_tier, 'ultrafast');
    assert.match(requests[0].messages[0].content, /权限模式：plan/);
    assert.match(JSON.stringify(requests[0].messages.at(-1).content), /Run two tool rounds/);
    assert.match(JSON.stringify(requests[2].messages.at(-1).content), /Refine the plan/);
    const userMessages = requests.flatMap(({ messages }) => messages.filter(({ role }) => role === 'user'));
    assert.doesNotMatch(JSON.stringify(userMessages), /\/(?:ultrafast|plan|mode|resume)/);

    input.write('/re');
    const repaint = visible(output, /\x1b\[2J/);
    output.rows++;
    output.emit('resize');
    const idle = await repaint;
    assert.match(idle, /Tool rounds complete/);
    assert.match(idle, /Shift\+Tab mode/);
    assert.match(idle, /\/resume\s+List or resume a saved session/);
    assert.doesNotMatch(idle, /Thinking…|Esc stop/);
    assert.doesNotMatch(idle, timer);

    const [previous] = await SessionManager.list(cwd, join(stateDir, 'cli-sessions'));
    input.write('\x03');
    input.write('Hold until clear\r');
    await heldRequest.promise;
    const cleared = visible(output, /Started new session [\da-f-]+/);
    input.write('/clear\r');
    const newSession = /Started new session ([\da-f-]+)/.exec(await cleared)[1];
    await interrupted.promise;
    assert.notEqual(newSession, previous.id);
    assert.equal(requests.length, 4);
    assert.match(formatTraceDisplay(join(stateDir, 'cli-logs', `${previous.id}.jsonl`)), /\[中断\] 本轮已中止/);
  } finally {
    input.end();
    for (const round of rounds) round.reply.resolve();
    await done;
  }
});

for (const promote of [false, true]) {
  test(promote ? 'TUI aborts an in-flight stream immediately when promoting a queued message on empty Enter'
    : 'TUI sends a queued message after the current turn finishes', { timeout: 5000 }, async t => {
    const { cwd, configPath, config } = fixture(t);
    const requests = [];
    const requested = Promise.withResolvers();
    const release = Promise.withResolvers();
    let abortedFirst = false;
    const server = createServer(async (req, res) => {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const index = requests.push(JSON.parse(Buffer.concat(parts))) - 1;
      const first = index === 0;
      if (first) {
        res.on('close', () => { if (!res.writableEnded) abortedFirst = true; });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (promote) {
          res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'Old streaming text...' }, finish_reason: null }] }) + '\n\n');
          requested.resolve();
          await Promise.race([release.promise, once(res, 'close')]);
          if (!res.writableEnded) res.end();
          return;
        }
        requested.resolve();
        await release.promise;
        for (const [chunk, finish_reason] of [[{ role: 'assistant', tool_calls: [{ index: 0, id: 'call_read', type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: 'fixture.txt' }) } }] }, null], [{}, 'tool_calls']]) {
          res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
            choices: [{ index: 0, delta: chunk, finish_reason }] }) + '\n\n');
        }
        res.end('data: [DONE]\n\n');
        return;
      }
      const delta = { role: 'assistant', content: index === 1 && !promote ? 'Original answer finished' : 'Queued answer finished' };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const [chunk, finish_reason] of [[delta, null], [{}, 'stop']]) {
        res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
          choices: [{ index: 0, delta: chunk, finish_reason }] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    config.defaultModel = 'fixture/fixture';
    config.modelProviders = { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'FIXTURE_KEY',
      models: [{ id: 'fixture' }] } };
    writeFileSync(configPath, JSON.stringify(config));
    writeFileSync(join(cwd, 'fixture.txt'), 'Readable fixture');

    const input = new PassThrough();
    const output = new PassThrough();
    input.isTTY = output.isTTY = true;
    input.setRawMode = value => { input.isRaw = value; };
    output.columns = 140;
    output.rows = 32;
    const ready = visible(output, /Shift\+Tab mode/);
    const done = runDarwinCli({ cwd, configPath, input, output, env: { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic' } });
    try {
      await ready;
      const streamed = promote ? visible(output, /Old streaming text\.\.\./) : undefined;
      input.write('Original task\r');
      await requested.promise;
      if (streamed) await streamed;
      const pending = visible(output, /▸ Queued follow-up  \(Enter to steer now\)/);
      input.write('Queued follow-up\r');
      await pending;
      const queuedFrame = visible(output, /\x1b\[2J/);
      output.rows++;
      output.emit('resize');
      assert.doesNotMatch(await queuedFrame, /❯ Queued follow-up/);
      assert.equal(requests.length, 1);

      if (promote) {
        // Notice we DO NOT resolve `release` yet: empty Enter must abort the old stream and finish the promoted turn immediately!
        const echoed = visible(output, /❯ Queued follow-up/);
        const answered = visible(output, /Queued answer finished/);
        const idle = visible(output, /Shift\+Tab mode/);
        input.write('\r');
        await echoed;
        await answered;
        await idle;
        assert.equal(abortedFirst, true);
        assert.equal(requests.length, 2);
        const messages = requests.at(-1).messages;
        assert.equal(messages.at(-1).role, 'user');
        assert.match(JSON.stringify(messages.at(-1).content), /Queued follow-up/);
      } else {
        const idle = visible(output, /Shift\+Tab mode/);
        release.resolve();
        await idle;
        assert.equal(requests.length, 3);
        const messages = requests.at(-1).messages;
        assert.equal(messages.at(-1).role, 'user');
        assert.match(JSON.stringify(messages.at(-1).content), /Queued follow-up/);
        assert.equal(requests[1].messages.at(-1).role, 'tool');
        assert.doesNotMatch(JSON.stringify(requests[1].messages), /Queued follow-up/);
        assert.match(JSON.stringify(messages.at(-2)), /Original answer finished/);
      }
    } finally {
      input.end();
      release.resolve();
      await done;
    }
  });
}

test('TUI steers without killing a running tool and clears Pi steering queue on Escape abort', { timeout: 10000 }, async t => {
  const { cwd, configPath, config } = fixture(t);
  const requests = [];
  const hold1 = join(cwd, 'release-tool-1');
  const hold2 = join(cwd, 'release-tool-2');
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const index = requests.push(JSON.parse(Buffer.concat(parts))) - 1;
    const delta = index === 0
      ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_bash_1', type: 'function',
        function: { name: 'bash', arguments: JSON.stringify({ command: `printf 'tool-1-running\\n'; for i in $(seq 1 200); do [ -f ${JSON.stringify(hold1)} ] && break; sleep 0.02; done; printf 'tool-1-done\\n'` }) } }] }
      : index === 1
        ? { role: 'assistant', content: 'Steered after tool' }
        : index === 2
          ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_bash_2', type: 'function',
            function: { name: 'bash', arguments: JSON.stringify({ command: `printf 'tool-2-running\\n'; for i in $(seq 1 200); do [ -f ${JSON.stringify(hold2)} ] && break; sleep 0.02; done; printf 'tool-2-done\\n'` }) } }] }
          : { role: 'assistant', content: 'Fresh turn clean' };
    const isTool = index === 0 || index === 2;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [chunk, finish_reason] of [[delta, null], [{}, isTool ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta: chunk, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  config.defaultModel = 'fixture/fixture';
  config.defaultMode = 'full-auto';
  config.modelProviders = { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'FIXTURE_KEY',
    models: [{ id: 'fixture' }] } };
  writeFileSync(configPath, JSON.stringify(config));

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 140;
  output.rows = 32;
  const ready = visible(output, /Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, env: { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic' } });
  try {
    await ready;
    const running1 = visible(output, /tool-1-running/);
    input.write('Start job one\r');
    await running1;
    const queued = visible(output, /▸ Steer during tool  \(Enter to steer now\)/);
    input.write('Steer during tool\r');
    await queued;
    const echoed = visible(output, /❯ Steer during tool/);
    input.write('\r');
    await echoed;
    const finished = visible(output, /Steered after tool/);
    const idle1 = visible(output, /Shift\+Tab mode/);
    writeFileSync(hold1, 'go');
    await finished;
    await idle1;
    assert.equal(requests.length, 2);
    assert.equal(requests[1].messages.at(-2).role, 'tool');
    assert.equal(requests[1].messages.at(-1).role, 'user');
    assert.match(JSON.stringify(requests[1].messages.at(-1).content), /Steer during tool/);

    // Phase 2: steer during tool 2, then press Esc to abort -> next turn must NOT leak the ghost steered message!
    const running2 = visible(output, /tool-2-running/);
    input.write('Start job two\r');
    await running2;
    const queued2 = visible(output, /▸ Ghost steer  \(Enter to steer now\)/);
    input.write('Ghost steer\r');
    await queued2;
    const echoed2 = visible(output, /❯ Ghost steer/);
    input.write('\r');
    await echoed2;
    const idleAfterAbort = visible(output, /Shift\+Tab mode/);
    input.write('\x1b');
    await idleAfterAbort;

    const freshDone = visible(output, /Fresh turn clean/);
    const idleFinal = visible(output, /Shift\+Tab mode/);
    input.write('Fresh turn\r');
    await freshDone;
    await idleFinal;
    const lastMessages = requests.at(-1).messages;
    assert.equal(lastMessages.at(-1).role, 'user');
    assert.match(JSON.stringify(lastMessages.at(-1).content), /Fresh turn/);
    assert.doesNotMatch(JSON.stringify(lastMessages), /Ghost steer/);
  } finally {
    writeFileSync(hold1, 'go');
    writeFileSync(hold2, 'go');
    input.end();
    await done;
  }
});

test('TUI shows slash command help, lists skills and MCP, and lists, inspects and starts rooms', { timeout: 5000 }, async t => {
  const { cwd, dir, stateDir, configPath, config } = fixture(t);
  config.defaultModel = 'fixture/chat';
  config.modelProviders = { fixture: { baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'FIXTURE_KEY',
    models: [{ id: 'chat' }, { id: 'other', efforts: ['high'] }] } };
  writeFileSync(configPath, JSON.stringify(config));
  const skill = join(cwd, '.darwin', 'skills', 'display-fixture');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\ndescription: Runtime skill evidence\n---\nModel-only body');
  const origin = 'http://127.0.0.1:3456';
  mkdirSync(stateDir);
  writeFileSync(join(stateDir, 'workbench.json'), JSON.stringify({ origin, bootstrap: 'bootstrap' }));
  const requests = [];
  let startBody;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname } = new URL(url);
    requests.push(pathname);
    if (pathname === '/api/rooms/v2/start') startBody = JSON.parse(options.body);
    if (pathname === '/api/pair') return Response.json({ csrf: 'csrf' }, { headers: { 'Set-Cookie': 'god_workbench=abc' } });
    return Response.json({
      '/api/tickets': { url: `${origin}/#ticket=pair-ticket` },
      '/api/deliveries': { deliveries: [{ id: 'existing', title: 'Existing room', project: 'example', state: 'running', stage: 'design', executionMode: 'room/v1' }] },
      '/api/deliveries/existing': { id: 'existing', title: 'Existing room', project: 'example', state: 'running', stage: 'design', executionMode: 'room/v1' },
      '/api/deliveries/existing/room': { members: [{ name: 'Fixture coordinator' }] },
      '/api/deliveries/existing/room/messages': { messages: [], nextCursor: null },
      '/api/deliveries/new-delivery': { id: 'new-delivery', title: 'New room', project: 'example', state: 'running', stage: 'room', executionMode: 'room/v2' },
      '/api/deliveries/new-delivery/room2': { roomId: 'new-room', title: 'New room', state: 'active', members: [{ name: 'coordinator', backend: 'codex', model: '', state: 'queued' }] },
      '/api/deliveries/new-delivery/room2/messages': { messages: [], nextCursor: null },
      '/api/sources/local': { id: 'local-requirement', sourceId: 'local-example' },
      '/api/room-templates': { items: [{ id: 'team', revision: 1 }] },
      '/api/rooms/prepare': { canStart: true, integrationDigest: 'digest', prepareHash: 'hash' },
      '/api/rooms/start': { deliveryId: 'new-delivery', roomId: 'new-room', state: 'ready' },
      '/api/rooms/v2/playbooks': { playbooks: [{ id: 'investigate', name: '只读排查', guidance: '排查根因' }] },
      '/api/rooms/v2/start': { deliveryId: 'new-delivery', roomId: 'new-room', state: 'active' },
    }[pathname]);
  });
  for (const [key, value] of Object.entries({ HOME: dir, PI_CODING_AGENT_DIR: join(dir, 'pi') })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  for (const plain of [false, true]) {
    const input = new PassThrough();
    const output = new PassThrough();
    input.isTTY = output.isTTY = true;
    input.setRawMode = mode => { input.isRaw = mode; };
    input.isRaw = false;
    output.columns = 140;
    output.rows = 40;
    const ready = visible(output, plain ? /darwin> / : /Auto-edit\s+·\s+fixture\/chat\s+·\s+ctx 0%[\s\S]*Shift\+Tab mode/);
    const welcome = plain ? undefined : visible(output, /1 skill · 0 MCP/);
    const done = runDarwinCli({ cwd, configPath, plain, input, output,
      env: { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic' } });
    await ready;
    if (!plain) {
      await welcome;
      assert.equal(input.isRaw, true);
      for (const tier of ['fast', 'ultrafast']) {
        const enabled = visible(output, new RegExp(`fixture/chat \\(${tier}\\)[^\\x1b]*Shift\\+Tab mode`));
        input.write(`/${tier}\r`);
        await enabled;
        const restored = visible(output, /fixture\/chat\s+·\s+ctx 0%[^\x1b]*Shift\+Tab mode/);
        input.write(`/${tier}\r`);
        await restored;
      }
      for (const [keys, pattern] of [
        ['\x1b[Z', /Full-auto\s+·\s+fixture\/chat/],
        ['/plan\r', /Entered Plan mode, plan file: /],
        ['\x1b[Z', /Full-auto\s+·\s+fixture\/chat/],
        ['\x1b[Z', /Auto-edit\s+·\s+fixture\/chat/],
        ['/plan\r', /Entered Plan mode, plan file: /],
        ['/plan\r', /Exited Plan mode \(restored auto-edit\)/],
        ['/plan on\r', /Entered Plan mode, plan file: /],
        ['/plan off\r', /Exited Plan mode \(now auto-edit\)/],
      ]) {
        const changed = visible(output, pattern);
        const composer = keys.startsWith('/') ? visible(output, /Shift\+Tab mode/) : undefined;
        input.write(keys);
        await changed;
        await composer;
      }
      const fileCompletion = visible(output, /display-fixture\/SKILL\.md/);
      input.write('@SKILL');
      await fileCompletion;
      input.write('\x03');
      const completion = visible(output, /\/skills\s+List or search loaded skills/);
      input.write('/sk');
      await completion;
      const skillList = visible(output, /• display-fixture — Runtime skill evidence/);
      input.write('ills disp\r');
      const skills = await skillList;
      assert.match(skills, /已加载技能（共 1 个）[\s\S]*项目技能/);
      assert.doesNotMatch(skills, /SKILL\.md|Darwin skills|Use the relevant skill|Model-only body/);
      const helpShown = visible(output, /Esc stop/);
      input.write('/help\r');
      const help = await helpShown;
      assert.match(help, /Core & Workflows[\s\S]*\/clarify —[\s\S]*\/split —[\s\S]*\/spec —[\s\S]*\/plan —[\s\S]*\/exec —[\s\S]*\/fix —[\s\S]*Session & System[\s\S]*\/skills —[\s\S]*\/mcp —[\s\S]*\/setting —/);
      assert.doesNotMatch(help, /\/mode —/);
      assert.match(help, /\/room — Inspect or start multi-agent room collaboration/);
      assert.match(help, /Shortcuts: Shift\+Tab mode · Ctrl\+O details · Ctrl\+J newline · ↑\/↓ history · PgUp\/PgDn scroll · Esc stop/);
      const mcpShown = visible(output, /No MCP servers configured/);
      input.write('/mcp\r');
      assert.match(await mcpShown, /Add mcpServers in config\.json/);

      const skillMenu = visible(output, /Skills \(1\)/);
      input.write('/skills\r');
      assert.match(await skillMenu, /display-fixture[\s\S]*Runtime skill evidence/);
      const detail = visible(output, /技能：display-fixture/);
      input.write('\r');
      assert.match(await detail, /SKILL\.md[\s\S]*Model-only body/);

      const modelMenu = visible(output, /Select model/);
      input.write('/model\r');
      assert.match(await modelMenu, /fixture\/chat[^\x1b]*current/);
      const changedModel = visible(output, /fixture\/other\s+·/);
      input.write('other\r');
      await changedModel;

      const thinkingMenu = visible(output, /Disable reasoning/);
      input.write('/thinking\r');
      assert.match(await thinkingMenu, /Thinking level[\s\S]*off  \[current\][\s\S]*high/);
      const thinkingChanged = visible(output, /Thinking level: high/);
      input.write('\x1b[B\r');
      await thinkingChanged;

      const speedMenu = visible(output, /Default, no service_tier override/);
      input.write('/speed\r');
      assert.match(await speedMenu, /Speed tier[\s\S]*default  \[current\][\s\S]*ultrafast/);
      const speedChanged = visible(output, /fixture\/other \(high · ultrafast\)/);
      input.write('\x1b[B'.repeat(3) + '\r');
      await speedChanged;

      const playbooks = visible(output, /只读排查/);
      input.write('/room playbooks\r');
      assert.match(await playbooks, /investigate/);
      const rooms = visible(output, /Attach room \(active\)/);
      input.write('/room \r');
      assert.match(await rooms, /Existing room/);
      const roomStatus = visible(output, /Fixture coordinator/);
      input.write('\r');
      await roomStatus;

      const roomApproval = visible(output, /Allow darwin_room\?/);
      input.write('/room --playbook investigate New room\r');
      assert.match(await roomApproval, /start · New room · investigate/);
      assert.ok(!requests.includes('/api/sources/local'));
      const roomStarted = visible(output, /\?delivery=new-delivery/);
      input.write('y');
      assert.match(await roomStarted, /小黑屋已发起：New room/);
      assert.deepEqual([startBody.title, startBody.goal, startBody.playbookId], ['New room', 'New room', 'investigate']);
      input.write('\x04');
    } else input.end();
    await done;
    assert.equal(input.isRaw, false);
  }
});

test('isSlashCommand and extractPromptImages separate file paths from commands and attach local images to prompts', { timeout: 10000 }, async t => {
  assert.equal(isSlashCommand('/help'), true);
  assert.equal(isSlashCommand('/room 目标'), true);
  assert.equal(isSlashCommand('/unknown'), true);
  assert.equal(isSlashCommand('/var/folders/wv/otty-paste/image-123.png 啥意思'), false);
  assert.equal(isSlashCommand('/Users/demo/a.ts'), false);
  assert.equal(isSlashCommand('/'), false);

  const { cwd, dir, configPath, config } = fixture(t);
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const imgDir = join(dir, 'my folder');
  mkdirSync(imgDir, { recursive: true });
  const imgPath = join(imgDir, 'shot.png');
  const plainImg = join(dir, 'paste.png');
  const oversized = join(dir, 'huge.png');
  writeFileSync(imgPath, pngBytes);
  writeFileSync(plainImg, pngBytes);
  writeFileSync(oversized, pngBytes);

  const extracted = extractPromptImages(
    `'${imgPath}' ${plainImg} /nonexistent/missing.png https://example.com/remote.png`,
    { cwd, homeDir: dir },
  );
  assert.deepEqual(extracted.names, ['shot.png', 'paste.png']);
  assert.equal(extracted.images.length, 2);
  assert.deepEqual(extracted.images.map(img => img.mimeType), ['image/png', 'image/png']);
  assert.equal(extracted.warnings.length, 0);

  const escapedPath = imgPath.replaceAll(' ', '\\ ');
  assert.deepEqual(extractPromptImages(`${escapedPath} 啥意思`, { cwd, homeDir: dir }).names, ['shot.png']);
  const over = extractPromptImages(oversized, { cwd, homeDir: dir, maxBytes: 10 });
  assert.equal(over.images.length, 0);
  assert.match(over.warnings[0], /图片过大/);

  const seenBodies = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seenBodies.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: '我看到图片了' }, null], [{}, 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'vision',
        choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  config.defaultModel = 'fixture/vision';
  config.modelProviders = { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'FIXTURE_KEY',
    models: [{ id: 'vision', input: ['text', 'image'] }] } };
  writeFileSync(configPath, JSON.stringify(config));

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 140;
  output.rows = 32;
  const ready = visible(output, /Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, env: { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic', HOME: dir } });
  try {
    await ready;
    const attached = visible(output, /▸ 📎 1 attached  \(Ctrl\+O to expand\)/);
    const reply = visible(output, /我看到图片了/);
    input.write(`${plainImg} 啥意思呢？我看不懂\r`);
    await attached;
    await reply;
    const expandedAttach = visible(output, /1\. paste\.png  \(image\/png/);
    input.write('\x0f');
    await expandedAttach;
    input.write('\x0f');
    assert.equal(seenBodies.length, 1);
    const userMsg = seenBodies[0].messages.findLast(m => m.role === 'user');
    assert.ok(Array.isArray(userMsg.content), 'multimodal prompt should send content blocks');
    assert.ok(userMsg.content.some(part => part.type === 'image_url' && part.image_url?.url?.startsWith('data:image/png;base64,')));
    assert.ok(userMsg.content.some(part => part.type === 'text' && part.text.includes('啥意思呢？')));

    const unknown = visible(output, /Unknown command\. Use \/help to list available commands\./);
    input.write('/notacommand\r');
    await unknown;
  } finally {
    input.end();
    await done;
  }
});

test('TUI mounts /room as a live view, forwards direct messages, streams SSE errors to main, and controls room state', { timeout: 10000 }, async t => {
  const { cwd, dir, configPath, stateDir, config } = fixture(t);
  config.defaultModel = 'fixture/chat';
  config.modelProviders = { fixture: { baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'FIXTURE_KEY', models: [{ id: 'chat' }] } };
  writeFileSync(configPath, JSON.stringify(config));
  mkdirSync(stateDir, { recursive: true });
  const origin = 'http://127.0.0.1:4568';
  writeFileSync(join(stateDir, 'workbench.json'), JSON.stringify({ origin, bootstrap: 'bootstrap' }));

  const encoder = new TextEncoder();
  let sseController;
  const sseConnected = Promise.withResolvers();
  const initialBoard = Promise.withResolvers();
  const roomState = {
    roomId: 'room-live', title: '实时协作', state: 'active',
    members: [{ name: 'coordinator', backend: 'agy', model: '', state: 'working' }],
  };
  const board = [
    { id: 'm1', seq: 1, senderKind: 'user', senderName: 'user', kind: 'brief', mentions: ['coordinator'], body: '实时协作' },
  ];
  const postedMessages = [];
  const postedActions = [];
  let roomReads = 0;

  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const parsed = new URL(url);
    const { pathname, searchParams } = parsed;
    if (pathname === '/api/tickets') return Response.json({ url: `${origin}/#ticket=live-ticket` });
    if (pathname === '/api/pair') return Response.json({ csrf: 'csrf' }, { headers: { 'Set-Cookie': 'god_workbench=live; Path=/' } });
    if (pathname === '/api/session') return Response.json({ csrf: 'csrf', eventCursor: 1 });
    if (pathname === '/api/events') {
      const stream = new ReadableStream({
        start(controller) {
          sseController = controller;
          controller.enqueue(encoder.encode('event: ready\ndata: {}\n\n'));
          sseConnected.resolve();
          options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (pathname === '/api/rooms/v2/start') {
      return Response.json({ deliveryId: 'room-live', roomId: 'room-live', state: 'active', created: true });
    }
    if (pathname === '/api/deliveries/room-live') {
      return Response.json({ id: 'room-live', executionMode: 'room/v2', title: roomState.title, state: roomState.state });
    }
    if (pathname === '/api/deliveries/room-live/room2') {
      roomReads++;
      return Response.json(roomState);
    }
    if (pathname === '/api/deliveries/room-live/room2/messages') {
      if (options.method === 'POST') {
        const body = JSON.parse(options.body);
        postedMessages.push(body);
        const seq = board.length + 1;
        board.push({ id: `m${seq}`, seq, senderKind: 'user', senderName: 'user', kind: 'chat', mentions: body.mentions ?? [], body: body.text });
        return Response.json({ id: `m${seq}`, seq, woken: ['coordinator'], queued: [] });
      }
      roomReads++;
      const afterSeq = Number(searchParams.get('afterSeq') ?? 0);
      if (!afterSeq) await initialBoard.promise;
      return Response.json({ messages: board.filter(m => m.seq > afterSeq), nextCursor: null });
    }
    if (pathname === '/api/deliveries/room-live/room2/actions') {
      const body = JSON.parse(options.body);
      postedActions.push(body);
      roomState.state = body.action === 'pause' ? 'paused' : body.action === 'cancel' ? 'cancelled' : 'active';
      return Response.json({ id: 'room-live', state: roomState.state });
    }
    return Response.json({});
  });

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 140;
  output.rows = 32;
  const ready = visible(output, /Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, env: { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic', HOME: dir } });
  try {
    await ready;
    const approval = visible(output, /Allow darwin_room\?/);
    input.write('/room 实时协作\r');
    await approval;

    const enteredRoom = visible(output, /Room: \[Room\] 实时协作/);
    const initialMsg = visible(output, /#1 \[你 · 任务说明 → @coordinator\]/);
    const initialStatus = visible(output, /成员：coordinator/);
    input.write('y');
    await sseConnected.promise;
    sseController.enqueue(encoder.encode('event: room_activity\ndata: {"roomId":"room-live","member":"coordinator","activity":{"kind":"edit","label":"正在编辑文件","since":0}}\n\n'));
    await new Promise(resolve => setImmediate(resolve));
    initialBoard.resolve();
    await enteredRoom;
    await initialMsg;
    assert.match(await initialStatus, /working · 正在编辑文件/);

    const reads = roomReads;
    const activity = visible(output, /coordinator · 正在查阅代码/);
    sseController.enqueue(encoder.encode('event: room_activity\ndata: {"roomId":"room-live","member":"coordinator","activity":{"kind":"read","label":"正在查阅代码","since":1}}\n\n'));
    await activity;
    const cleared = visible(output, /active · 1 member/);
    sseController.enqueue(encoder.encode('event: room_activity\ndata: {"roomId":"room-live","member":"coordinator","activity":null}\n\n'));
    await cleared;
    assert.equal(roomReads, reads);

    const sentEcho = visible(output, /#2 \[你 → @coordinator\]/);
    input.write('先查日志\r');
    await sentEcho;
    assert.equal(postedMessages.length, 1);
    assert.equal(postedMessages[0].text, '先查日志');
    assert.deepEqual(postedMessages[0].mentions, ['coordinator']);

    const backMain = visible(output, /Started & attached room: 实时协作/);
    input.write('/agents main\r');
    await backMain;

    // Push a live SSE failure event while user is on main view -> main must alert immediately!
    roomState.members[0].state = 'stopped';
    board.push({
      id: 'm3', seq: 3, senderKind: 'system', senderName: 'system', kind: 'notice',
      mentions: ['user'], body: '成员 coordinator 启动失败：AGY 执行连接失败',
    });
    const mainAlert = visible(output, /⚠ Room "实时协作" error: 成员 coordinator 启动失败/);
    const footerError = visible(output, /✗ \[Room\] 实时协作/);
    sseController.enqueue(encoder.encode('id: 2\nevent: change\ndata: {"deliveryId":"room-live"}\n\n'));
    await mainAlert;
    await footerError;

    const paused = visible(output, /Paused room \(room-live\)\./);
    input.write('/room pause room-live\r');
    await paused;
    const cancelled = visible(output, /Cancelled room \(room-live\)\./);
    input.write('/room cancel room-live\r');
    await cancelled;
    assert.deepEqual(postedActions, [{ action: 'pause' }, { action: 'cancel' }]);
  } finally {
    input.end();
    await done;
  }
});

test('createDarwinSession injects session-associated rooms into system prompt for main model turns', { timeout: 5000 }, async t => {
  const { cwd, stateDir, config } = fixture(t);
  const prompts = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    prompts.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: '已读取当前会话关联的小黑屋' }, null], [{}, 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'f', object: 'chat.completion.chunk', created: 1, model: 'chat', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const active = await createDarwinSession({
    cwd, stateDir, env: { FIXTURE_KEY: 'synthetic' },
    config: { ...config, defaultModel: 'fixture/chat', modelProviders: { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'FIXTURE_KEY', models: [{ id: 'chat' }] } } },
    getSessionRooms: () => [{ deliveryId: 'room-session-1', title: '查询 youfi', state: 'active' }],
  });
  t.after(() => active.dispose());
  await active.session.prompt('小黑屋里有什么结论？');
  assert.match(prompts[0].messages[0].content, /本 CLI 会话已关联的小黑屋[\s\S]*deliveryId=room-session-1[\s\S]*查询 youfi/);
});

test('switching sessions via /clear discards delayed old-room sync responses and blocks unmounted /room status', { timeout: 10000 }, async t => {
  const { cwd, dir, configPath, stateDir, config } = fixture(t);
  config.defaultModel = 'fixture/chat';
  config.modelProviders = { fixture: { baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'FIXTURE_KEY', models: [{ id: 'chat' }] } };
  writeFileSync(configPath, JSON.stringify(config));
  mkdirSync(stateDir, { recursive: true });
  const origin = 'http://127.0.0.1:4569';
  writeFileSync(join(stateDir, 'workbench.json'), JSON.stringify({ origin, bootstrap: 'bootstrap' }));

  const encoder = new TextEncoder();
  let sseController;
  const sseConnected = Promise.withResolvers();
  let delayedFetchStarted = Promise.withResolvers();
  let releaseDelayedFetch = Promise.withResolvers();
  let msgCalls = 0;

  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const { pathname } = new URL(url);
    if (pathname === '/api/tickets') return Response.json({ url: `${origin}/#ticket=race-ticket` });
    if (pathname === '/api/pair') return Response.json({ csrf: 'csrf' }, { headers: { 'Set-Cookie': 'god_workbench=race; Path=/' } });
    if (pathname === '/api/session') return Response.json({ csrf: 'csrf', eventCursor: 1 });
    if (pathname === '/api/events') {
      const stream = new ReadableStream({
        start(controller) {
          sseController = controller;
          controller.enqueue(encoder.encode('event: ready\ndata: {}\n\n'));
          sseConnected.resolve();
          options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (pathname === '/api/rooms/v2/start') {
      return Response.json({ deliveryId: 'room-old', roomId: 'room-old', state: 'active', created: true });
    }
    if (pathname === '/api/deliveries/room-old') {
      return Response.json({ id: 'room-old', executionMode: 'room/v2', title: '旧房间 A', state: 'active' });
    }
    if (pathname === '/api/deliveries/room-old/room2') {
      return Response.json({ roomId: 'room-old', title: '旧房间 A', state: 'active', members: [{ name: 'coordinator', backend: 'agy', state: 'working' }] });
    }
    if (pathname === '/api/deliveries/room-old/room2/messages') {
      msgCalls++;
      if (msgCalls === 1) {
        return Response.json({ messages: [{ id: 'm1', seq: 1, senderKind: 'user', senderName: 'user', kind: 'brief', mentions: ['coordinator'], body: '旧房间目标' }], nextCursor: null });
      }
      // Second call (from SSE change): hold until after /clear switches session!
      delayedFetchStarted.resolve();
      await releaseDelayedFetch.promise;
      return Response.json({
        messages: [{ id: 'm2', seq: 2, senderKind: 'system', senderName: 'system', kind: 'notice', mentions: ['user'], body: '成员 coordinator 启动失败：旧房间延迟泄漏' }],
        nextCursor: null,
      });
    }
    return Response.json({});
  });

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 140;
  output.rows = 32;
  const ready = visible(output, /Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, env: { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic', HOME: dir } });
  try {
    await ready;
    const approval = visible(output, /Allow darwin_room\?/);
    input.write('/room 旧房间 A\r');
    await approval;
    const entered = visible(output, /旧房间目标/);
    input.write('y');
    await entered;
    await sseConnected.promise;

    // Trigger SSE refresh on old room, wait until its message fetch is in-flight.
    sseController.enqueue(encoder.encode('id: 2\nevent: change\ndata: {"deliveryId":"room-old"}\n\n'));
    await delayedFetchStarted.promise;

    // Switch to a brand new session via /clear, capture all output after /clear.
    const cleared = visible(output, /Started new session/);
    input.write('/clear\r');
    await cleared;
    let newSessionOutput = '';
    const capture = chunk => { newSessionOutput += String(chunk); };
    output.on('data', capture);

    // Release the stale delayed response from old room A — must be completely ignored!
    releaseDelayedFetch.resolve();
    await new Promise(r => setTimeout(r, 40));
    assert.doesNotMatch(newSessionOutput, /旧房间延迟泄漏|旧房间 A/);

    // Explicit /room status on unmounted old room must be rejected in the new session.
    const blocked = visible(output, /Room \(room-old\) is not attached to this session/);
    input.write('/room status room-old\r');
    await blocked;
    output.off('data', capture);
  } finally {
    input.end();
    await done;
  }
});

test('TUI /session prints full session details and /resume + --resume accept unique short prefixes', { timeout: 10000 }, async t => {
  const { cwd, configPath, stateDir, config } = fixture(t);
  const env = { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic' };
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Session fixture ok' }, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  config.defaultModel = 'fixture/fixture';
  config.modelProviders = { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'FIXTURE_KEY',
    models: [{ id: 'fixture' }] } };
  writeFileSync(configPath, JSON.stringify(config));

  const first = await createDarwinSession({ cwd, config, stateDir, env });
  const firstId = first.session.sessionId;
  const firstShort = shortSessionId(firstId);
  const firstFile = first.session.sessionFile;
  try {
    await first.session.prompt('First saved session message');
  } finally { await first.dispose(); }

  // CLI resumeId accepts a unique short ID (including UUIDv7 suffix) directly.
  const resumedByShort = await createDarwinSession({ cwd, config, stateDir, env, resumeId: firstShort });
  try {
    assert.equal(resumedByShort.session.sessionId, firstId);
  } finally { await resumedByShort.dispose(); }

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 220;
  output.rows = 32;
  let transcript = '';
  output.on('data', chunk => { transcript += chunk.toString(); });
  const ready = visible(output, /Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, env });
  try {
    await ready;
    // /session displays full UUID, short resume hint, and session file path.
    const sessionInfo = visible(output, /Resume:  darwin --resume /);
    const afterSession = visible(output, /Shift\+Tab mode/);
    input.write('/session\r');
    const infoFrame = await sessionInfo;
    await afterSession;
    assert.match(infoFrame, /Session: [0-9a-f-]{36}/);
    assert.match(infoFrame, /File:    .*cli-sessions/);

    // /resume <shortId> switches to the first saved session even when both UUIDv7s share the same minute prefix.
    const resumed = visible(output, new RegExp(`Resumed session ${firstId}`));
    const afterResume = visible(output, /Shift\+Tab mode/);
    input.write(`/resume ${firstShort}\r`);
    await resumed;
    await afterResume;
    assert.match(transcript, /First saved session message/);
    assert.ok(transcript.includes(`·  ${firstId}`));

    // /session now reports the resumed session's exact ID and file.
    const secondInfo = visible(output, new RegExp(`Session: ${firstId}`));
    const afterSecondInfo = visible(output, /Shift\+Tab mode/);
    input.write('/session\r');
    const secondFrame = await secondInfo;
    await afterSecondInfo;
    assert.ok(secondFrame.includes(firstFile));

    // /resume with the current session's short ID tells the user they are already in it.
    const alreadyHere = visible(output, new RegExp(`Already in session ${firstId}`));
    input.write(`/resume ${firstShort}\r`);
    await alreadyHere;
  } finally {
    input.end();
    await done;
  }
});

test('parsePlanSteps extracts vertical slices and checkboxes, and darwin_steps updates live TUI checklist', { timeout: 10000 }, async t => {
  assert.deepEqual(parsePlanSteps([
    '## 切片列表',
    '### P-001 复现并定位问题',
    '- status: done',
    '### P-002 修复核心逻辑',
    '- status: in_progress',
    '### P-003 补充回归测试',
    '- status: blocked',
    '```md',
    '### P-999 代码块里应忽略',
    '- status: pending',
    '```',
  ].join('\n')), [
    { title: 'P-001 复现并定位问题', status: 'done' },
    { title: 'P-002 修复核心逻辑', status: 'in_progress' },
    { title: 'P-003 补充回归测试', status: 'failed' },
  ]);
  assert.deepEqual(parsePlanSteps('- [x] 完成\n- [~] 进行中\n- [ ] 待办\n- [-] 跳过\n- [!] 失败'), [
    { title: '完成', status: 'done' },
    { title: '进行中', status: 'in_progress' },
    { title: '待办', status: 'pending' },
    { title: '跳过', status: 'skipped' },
    { title: '失败', status: 'failed' },
  ]);

  const { cwd, configPath, config } = fixture(t);
  let turnIndex = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const step = turnIndex++;
    const delta = step === 0
      ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_steps_1', type: 'function',
        function: { name: 'darwin_steps', arguments: JSON.stringify({ steps: [
          { title: '检查端口连通性', status: 'done' },
          { title: '排查服务日志', status: 'in_progress' },
          { title: '验证修复结果', status: 'pending' },
        ] }) } }] }
      : { role: 'assistant', content: '步骤已更新。' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ id: 'f', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ id: 'f', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta: {}, finish_reason: step === 0 ? 'tool_calls' : 'stop' }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  config.defaultModel = 'fixture/fixture';
  config.defaultMode = 'plan';
  config.modelProviders = { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'FIXTURE_KEY',
    models: [{ id: 'fixture' }] } };
  writeFileSync(configPath, JSON.stringify(config));

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 140;
  output.rows = 32;
  const ready = visible(output, /Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, env: { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic' } });
  try {
    await ready;
    const checklist = visible(output, /1\/3 steps[\s\S]*└ ✓ 检查端口连通性[\s\S]*● 排查服务日志[\s\S]*○ 验证修复结果/);
    const reply = visible(output, /步骤已更新。/);
    input.write('按步骤排查\r');
    const frame = await checklist;
    await reply;
    assert.doesNotMatch(frame, /darwin_steps/);
  } finally {
    input.end();
    await done;
  }
});

test('loadCliSettings and saveCliSettings default to English, honor config fallback, and persist language, vision, toolModel, and statusLine with 0600 mode', t => {
  const { stateDir } = fixture(t);
  assert.deepEqual(loadCliSettings(stateDir), {
    language: 'en', visionModel: null, visionMode: 'auto', nonVisionModels: [], toolModel: null, statusLine: DEFAULT_STATUS_LINE_ITEMS,
  });
  assert.deepEqual(loadCliSettings(stateDir, {
    uiLanguage: 'zh', visionModel: 'magpie/dgb-grok/grok-4.7', visionMode: 'always', toolModel: 'openai/gpt-4o-mini', statusLine: ['model', 'session-id'],
  }), {
    language: 'zh', visionModel: 'magpie/dgb-grok/grok-4.7', visionMode: 'always', nonVisionModels: [], toolModel: 'openai/gpt-4o-mini', statusLine: ['model', 'session-id'],
  });
  assert.deepEqual(loadCliSettings(stateDir, { language: 'zh-CN', visionModel: { provider: 'magpie', id: 'grok-4.7' }, toolModel: 'off' }), {
    language: 'zh', visionModel: 'magpie/grok-4.7', visionMode: 'auto', nonVisionModels: [], toolModel: 'off', statusLine: DEFAULT_STATUS_LINE_ITEMS,
  });

  const saved = saveCliSettings(stateDir, { language: 'zh', visionModel: 'magpie/dgb-grok/grok-4.7', toolModel: 'anthropic/claude-haiku-4-5', statusLine: ['model', 'darwin-version'] });
  const file = cliSettingsPath(stateDir);
  assert.deepEqual(saved, {
    path: file, settings: { language: 'zh', visionModel: 'magpie/dgb-grok/grok-4.7', toolModel: 'anthropic/claude-haiku-4-5', statusLine: ['model', 'darwin-version'] },
  });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).language, 'zh');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  // Persisted setting overrides config fallback, including explicitly disabling visionModel/toolModel or clearing statusLine.
  assert.deepEqual(loadCliSettings(stateDir, { uiLanguage: 'en', visionModel: 'other/vision', toolModel: 'other/tool', statusLine: ['mode'] }), {
    language: 'zh', visionModel: 'magpie/dgb-grok/grok-4.7', visionMode: 'auto', nonVisionModels: [], toolModel: 'anthropic/claude-haiku-4-5', statusLine: ['model', 'darwin-version'],
  });
  saveCliSettings(stateDir, { visionModel: null, toolModel: 'off', statusLine: [] });
  assert.deepEqual(loadCliSettings(stateDir, { uiLanguage: 'en', visionModel: 'other/vision', toolModel: 'other/tool', statusLine: ['mode'] }), {
    language: 'zh', visionModel: null, visionMode: 'auto', nonVisionModels: [], toolModel: 'off', statusLine: [],
  });

  // Corrupted file falls back safely.
  writeFileSync(file, '{not json');
  assert.deepEqual(loadCliSettings(stateDir), {
    language: 'en', visionModel: null, visionMode: 'auto', nonVisionModels: [], toolModel: null, statusLine: DEFAULT_STATUS_LINE_ITEMS,
  });
  assert.equal(localizedCommands('en').find(c => c.name === '/setting')?.description, 'Configure Darwin CLI settings (UI language, vision model, etc.)');
  assert.equal(localizedCommands('zh').find(c => c.name === '/setting')?.description, '配置 Darwin CLI 设置（界面语言、视觉模型等）');

  // Vision helper edge cases: in auto mode, skip vision proxy when primary model supports images!
  assert.equal(normalizeVisionModel('off'), null);
  assert.equal(normalizeVisionModel('关闭'), null);
  assert.equal(normalizeVisionModel('magpie/dgb-grok/grok-4.7'), 'magpie/dgb-grok/grok-4.7');
  assert.equal(normalizeVisionModel('not-a-model'), undefined);
  assert.equal(shouldProxyVision({ provider: 'fixture', id: 'sol', input: ['text'] }, { visionModel: 'fixture/grok', visionMode: 'auto' }), true);
  assert.equal(shouldProxyVision({ provider: 'fixture', id: 'claude', input: ['text', 'image'] }, { visionModel: 'fixture/grok', visionMode: 'auto' }), false);
  assert.equal(shouldProxyVision({ provider: 'fixture', id: 'sol', input: ['text', 'image'] }, { visionModel: 'fixture/grok', visionMode: 'auto', nonVisionModels: ['fixture/sol'] }), true);
  assert.equal(shouldProxyVision({ provider: 'fixture', id: 'claude', input: ['text', 'image'] }, { visionModel: 'fixture/grok', visionMode: 'always' }), true);
  assert.equal(shouldProxyVision({ provider: 'fixture', id: 'grok', input: ['text'] }, { visionModel: 'fixture/grok', visionMode: 'always' }), false);
  assert.equal(shouldProxyVision({ provider: 'fixture', id: 'sol', input: ['text'] }, { visionModel: null, visionMode: 'auto' }), false);
  assert.equal(isImageUnsupportedError('400 Model does not support image input'), true);
  assert.equal(isImageUnsupportedError('当前模型不支持图片识别'), true);
  assert.equal(isImageUnsupportedError('Rate limit exceeded'), false);
  const stripped = stripImageBlocksFromMessages([{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', data: 'abc', mimeType: 'image/png' }] }]);
  assert.equal(stripped.changed, true);
  assert.deepEqual(stripped.messages[0].content, [{ type: 'text', text: 'hi' }]);
  assert.equal(stripImageBlocksFromMessages([{ role: 'user', content: 'plain' }]).changed, false);
  const avail = [{ provider: 'magpie', id: 'jarvisai/gpt-6.1-sol' }, { provider: 'magpie', id: 'dgb-grok/grok-4.7' }];
  assert.equal(matchAvailableModel(avail, 'grok').model?.id, 'dgb-grok/grok-4.7');
  assert.equal(matchAvailableModel(avail, 'magpie').model, null);
  assert.equal(matchAvailableModel(avail, 'magpie').matches.length, 2);
  assert.match(formatVisionContextBlock({ visionModelSpec: 'fixture/grok', names: ['a.png'], description: 'Error 502' }),
    /\[Image content extracted by vision model fixture\/grok \(a\.png\)\][\s\S]*Error 502/);
});

test('TUI defaults to English, switches language live via /setting, and persists preference across restarts', { timeout: 10000 }, async t => {
  const { cwd, configPath, stateDir, config } = fixture(t);
  config.defaultModel = 'fixture/chat';
  config.modelProviders = { fixture: { baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'FIXTURE_KEY', models: [{ id: 'chat' }] } };
  writeFileSync(configPath, JSON.stringify(config));
  const env = { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic' };

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 140;
  output.rows = 32;
  const ready = visible(output, /Auto-edit\s+·\s+fixture\/chat\s+·\s+ctx 0%[\s\S]*Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, env });
  try {
    await ready;
    // Direct switch to Chinese updates status bar and command menu immediately and persists to stateDir.
    const switchedZh = visible(output, /自动编辑\s+·\s+fixture\/chat\s+·\s+上下文 0%[\s\S]*Shift\+Tab 模式/);
    input.write('/setting lang zh\r');
    await switchedZh;
    assert.equal(loadCliSettings(stateDir).language, 'zh');

    // Interactive /setting picker opens in Chinese and switches live back to English.
    const settingsMenu = visible(output, /设置[\s\S]*默认语言[\s\S]*中文 \(zh\)/);
    input.write('/setting\r');
    await settingsMenu;
    const langMenu = visible(output, /选择默认界面语言[\s\S]*English \(en\)[\s\S]*中文 \(zh\)  \[当前\]/);
    input.write('\r');
    await langMenu;
    const switchedEn = visible(output, /Auto-edit\s+·\s+fixture\/chat\s+·\s+ctx 0%[\s\S]*Shift\+Tab mode/);
    input.write('\r');
    await switchedEn;
    assert.equal(loadCliSettings(stateDir).language, 'en');

    // Switch back to Chinese via shorthand `/setting zh`, then close and restart to verify persistence.
    const savedZh = visible(output, /默认语言已切换为 中文 \(zh\)/);
    input.write('/setting zh\r');
    await savedZh;
    assert.equal(loadCliSettings(stateDir).language, 'zh');
  } finally {
    input.end();
    await done;
  }

  // Second launch in the same stateDir boots directly in Chinese!
  const input2 = new PassThrough();
  const output2 = new PassThrough();
  input2.isTTY = output2.isTTY = true;
  input2.setRawMode = value => { input2.isRaw = value; };
  output2.columns = 140;
  output2.rows = 32;
  const readyZh = visible(output2, /自动编辑\s+·\s+fixture\/chat\s+·\s+上下文 0%[\s\S]*Shift\+Tab 模式/);
  const done2 = runDarwinCli({ cwd, configPath, input: input2, output: output2, env });
  try {
    await readyZh;
  } finally {
    input2.end();
    await done2;
  }
});

test('vision proxy assists non-vision models, skips vision-capable main models, and auto-learns on image rejection', { timeout: 15_000 }, async t => {
  const { cwd, dir, configPath, stateDir, config } = fixture(t);
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const shotPath = join(cwd, 'shot.png');
  writeFileSync(shotPath, pngBytes);

  const seen = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    seen.push(body);
    const hasImg = body.messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url'));
    if (body.model === 'sol-mislabelled' && hasImg) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Model sol-mislabelled does not support image input' } }));
      return;
    }
    let delta;
    let finish = 'stop';
    if (body.model === 'grok') {
      const isReadTool = body.messages.some(m => JSON.stringify(m.content).includes('read by the assistant'));
      const text = isReadTool
        ? 'Read-tool vision text: status=503 Service Unavailable'
        : hasImg
          ? 'Screenshot shows HTTP 502 Bad Gateway on /api/login'
          : 'NO_IMAGE_RECEIVED';
      delta = { role: 'assistant', content: text };
    } else if (body.model === 'claude') {
      delta = { role: 'assistant', content: hasImg ? 'Claude saw the image directly' : 'CLAUDE_MISSED_IMAGE' };
    } else if (body.model === 'sol-mislabelled') {
      delta = { role: 'assistant', content: 'Mislabelled-sol recovered via grok text' };
    } else if (body.model === 'sol') {
      const last = body.messages.at(-1);
      const raw = JSON.stringify(last.content);
      if (last.role === 'user' && raw.includes('Read local screenshot')) {
        delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'call_read_img', type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: 'shot.png' }) } }] };
        finish = 'tool_calls';
      } else if (last.role === 'tool') {
        delta = { role: 'assistant', content: 'Sol read-tool conclusion: upstream returned 503' };
      } else {
        delta = { role: 'assistant', content: 'Sol diagnosis: check /api/login gateway for 502' };
      }
    } else {
      delta = { role: 'assistant', content: 'unexpected model' };
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: body.model,
      choices: [{ index: 0, delta: {}, finish_reason: finish }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });

  config.defaultModel = 'fixture/sol';
  config.modelProviders = {
    fixture: {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      apiKeyEnv: 'FIXTURE_KEY',
      models: [
        { id: 'sol', input: ['text'] },
        { id: 'claude', input: ['text', 'image'] },
        { id: 'sol-mislabelled', input: ['text', 'image'] },
        { id: 'grok' }, // intentionally omits 'image' to verify resolveVisionModel enables image input
      ],
    },
  };
  writeFileSync(configPath, JSON.stringify(config));
  const env = { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic', HOME: dir, PI_CODING_AGENT_DIR: join(dir, 'pi') };

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 160;
  output.rows = 34;
  const ready = visible(output, /Auto-edit\s+·\s+fixture\/sol[\s\S]*Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, env });
  try {
    await ready;
    // 1. Configure grok as vision model using shorthand `/setting vision grok` (defaults to auto mode).
    const configured = visible(output, /Vision model set to fixture\/grok \(mode: auto/);
    const afterConfig = visible(output, /Shift\+Tab mode/);
    input.write('/setting vision grok\r');
    await configured;
    await afterConfig;
    assert.equal(loadCliSettings(stateDir).visionModel, 'fixture/grok');
    assert.equal(loadCliSettings(stateDir).visionMode, 'auto');

    // /session surfaces the active vision model and mode.
    const sessInfo = visible(output, /Vision:  fixture\/grok \(auto\)/);
    const afterSess = visible(output, /Shift\+Tab mode/);
    input.write('/session\r');
    await sessInfo;
    await afterSess;

    // 2. Primary model is text-only `sol` -> grok reads image first, sol gets pure text only!
    const attachedVia = visible(output, /▸ 📎 1 attached · via grok  \(Ctrl\+O to expand\)/);
    const solReply = visible(output, /Sol diagnosis: check \/api\/login gateway for 502/);
    const afterTurn1 = visible(output, /Shift\+Tab mode/);
    input.write(`${shotPath} 帮我看看这个报错\r`);
    await attachedVia;
    await solReply;
    await afterTurn1;

    assert.equal(seen.length, 2);
    assert.equal(seen[0].model, 'grok');
    assert.ok(seen[0].messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url' && p.image_url?.url?.startsWith('data:image/png;base64,'))));
    assert.equal(seen[1].model, 'sol');
    assert.doesNotMatch(JSON.stringify(seen[1].messages), /"image_url"/, 'non-vision primary model must receive pure text only');
    const solUserText = JSON.stringify(seen[1].messages.at(-1).content);
    assert.match(solUserText, /Image content extracted by vision model fixture\/grok \(shot\.png\)/);
    assert.match(solUserText, /Screenshot shows HTTP 502 Bad Gateway on \/api\/login/);

    // Ctrl+O expands the attachment to show grok's extracted visual description.
    const expanded = visible(output, /Screenshot shows HTTP 502 Bad Gateway on \/api\/login/);
    input.write('\x0f');
    await expanded;
    input.write('\x0f');

    // 3. When text-only `sol` calls `read` on shot.png, tool_result proxies it through grok into text!
    const readDone = visible(output, /Sol read-tool conclusion: upstream returned 503/);
    const afterTurn2 = visible(output, /Shift\+Tab mode/);
    input.write('Read local screenshot\r');
    await readDone;
    await afterTurn2;
    assert.equal(seen.length, 5); // sol(tool_call) -> grok(read proxy) -> sol(final)
    assert.equal(seen[2].model, 'sol');
    assert.equal(seen[3].model, 'grok');
    assert.ok(seen[3].messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url')));
    assert.equal(seen[4].model, 'sol');
    assert.doesNotMatch(JSON.stringify(seen[4].messages), /"image_url"/);
    assert.match(JSON.stringify(seen[4].messages.at(-1)), /Read-tool vision text: status=503 Service Unavailable/);

    // 4. Switch to vision-capable `claude` -> grok is NOT called; claude receives image_url directly!
    const switchedClaude = visible(output, /fixture\/claude[^\n]*Shift\+Tab mode/);
    input.write('/model fixture/claude\r');
    await switchedClaude;
    const beforeClaude = seen.length;
    const claudeReply = visible(output, /Claude saw the image directly/);
    const afterClaude = visible(output, /Shift\+Tab mode/);
    input.write(`${shotPath} direct check\r`);
    await claudeReply;
    await afterClaude;
    assert.equal(seen.length, beforeClaude + 1);
    assert.equal(seen.at(-1).model, 'claude');
    assert.ok(seen.at(-1).messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url')));

    // 5. Switch to `sol-mislabelled` (falsely declares image support, rejects image_url with 400):
    //    auto-learns nonVisionModels, strips old images from context, retries via grok, and succeeds!
    const switchedMislabelled = visible(output, /fixture\/sol-mislabelled[^\n]*Shift\+Tab mode/);
    input.write('/model fixture/sol-mislabelled\r');
    await switchedMislabelled;
    const beforeFallback = seen.length;
    const fallbackReply = visible(output, /Mislabelled-sol recovered via grok text/);
    const afterFallback = visible(output, /Shift\+Tab mode/);
    input.write(`${shotPath} test fallback\r`);
    await fallbackReply;
    await afterFallback;
    // Direct try (400) -> grok (vision) -> sol-mislabelled (pure text retry)
    assert.equal(seen.length, beforeFallback + 3);
    assert.equal(seen[beforeFallback].model, 'sol-mislabelled');
    assert.equal(seen[beforeFallback + 1].model, 'grok');
    assert.equal(seen[beforeFallback + 2].model, 'sol-mislabelled');
    assert.doesNotMatch(JSON.stringify(seen[beforeFallback + 2].messages), /"image_url"/);
    assert.deepEqual(loadCliSettings(stateDir).nonVisionModels, ['fixture/sol-mislabelled']);

    // Next image turn on `sol-mislabelled` goes straight to grok -> sol-mislabelled (no 400 wasted!).
    const beforeLearned = seen.length;
    const learnedReply = visible(output, /Mislabelled-sol recovered via grok text/);
    const afterLearned = visible(output, /Shift\+Tab mode/);
    input.write(`${shotPath} second image\r`);
    await learnedReply;
    await afterLearned;
    assert.equal(seen.length, beforeLearned + 2);
    assert.equal(seen[beforeLearned].model, 'grok');
    assert.equal(seen[beforeLearned + 1].model, 'sol-mislabelled');

    // 6. Interactive `/setting` -> Vision model -> Off disables vision proxy and persists null.
    const settingsPicker = visible(output, /Settings[\s\S]*Vision model[\s\S]*fixture\/grok · auto[\s\S]*Vision mode/);
    input.write('/setting\r');
    await settingsPicker;
    const visionPicker = visible(output, /Select vision model[\s\S]*Off[\s\S]*fixture\/grok  \[current\]/);
    input.write('\x1b[B\r');
    await visionPicker;
    const turnedOff = visible(output, /Vision model disabled/);
    input.write('\r');
    await turnedOff;
    assert.equal(loadCliSettings(stateDir).visionModel, null);
  } finally {
    input.end();
    await done;
  }
});

test('TUI /statusline configures bottom status bar interactively with live preview, supports direct args, and persists across restarts', { timeout: 10_000 }, async t => {
  const { cwd, dir, configPath, stateDir, config } = fixture(t);
  config.defaultModel = 'fixture/chat';
  config.modelProviders = { fixture: { baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'FIXTURE_KEY', models: [{ id: 'chat' }] } };
  writeFileSync(configPath, JSON.stringify(config));
  const env = { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic', HOME: dir, PI_CODING_AGENT_DIR: join(dir, 'pi') };

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 160;
  output.rows = 34;
  const ready = visible(output, /Auto-edit\s+·\s+fixture\/chat[\s\S]*Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, env });
  try {
    await ready;
    // 1. Open interactive `/statusline` picker, toggle `mode` off (live preview updates), then Esc reverts without saving.
    const menu = visible(output, /Configure Status Line[\s\S]*Select which items to display[\s\S]*\[x\] mode[\s\S]*\[x\] session-id/);
    input.write('/statusline\r');
    await menu;
    const previewOff = visible(output, /❯ \[ \] mode/);
    input.write(' ');
    await previewOff;
    const reverted = visible(output, /● Auto-edit\s+·\s+fixture\/chat[\s\S]*Shift\+Tab mode/);
    input.write('\x1b');
    await reverted;
    assert.deepEqual(loadCliSettings(stateDir).statusLine, DEFAULT_STATUS_LINE_ITEMS);

    // 2. Open `/statusline` again, search `output`, toggle `total-output-tokens` ON with Space, Enter to save.
    const menu2 = visible(output, /Configure Status Line[\s\S]*Type to search/);
    input.write('/statusline\r');
    await menu2;
    const filtered = visible(output, /Filter: output[\s\S]*\[ \] total-output-tokens/);
    input.write('output');
    await filtered;
    const checked = visible(output, /\[x\] total-output-tokens/);
    input.write(' ');
    await checked;
    const saved = visible(output, /Status line updated:[\s\S]*total-output-tokens/);
    const barWithOut = visible(output, /out 0[\s\S]*Shift\+Tab mode/);
    input.write('\r');
    await saved;
    await barWithOut;
    assert.ok(loadCliSettings(stateDir).statusLine.includes('total-output-tokens'));

    // 3. Direct replacement & incremental +/- arguments + reset.
    const direct = visible(output, /Status line updated: model, session-id/);
    input.write('/statusline model session-id\r');
    await direct;
    assert.deepEqual(loadCliSettings(stateDir).statusLine, ['model', 'session-id']);

    const inc = visible(output, /Status line updated: model, darwin-version/);
    const barWithVer = visible(output, /fixture\/chat\s+·\s+v0\.1\.0/);
    input.write('/statusline +darwin-version -session-id\r');
    await inc;
    await barWithVer;
    assert.deepEqual(loadCliSettings(stateDir).statusLine, ['model', 'darwin-version']);
  } finally {
    input.end();
    await done;
  }

  // 4. Restart in the same stateDir -> boots directly with saved statusLine (`model`, `darwin-version`).
  const input2 = new PassThrough();
  const output2 = new PassThrough();
  input2.isTTY = output2.isTTY = true;
  input2.setRawMode = value => { input2.isRaw = value; };
  output2.columns = 160;
  output2.rows = 34;
  const bootedCustom = visible(output2, /fixture\/chat\s+·\s+v0\.1\.0/);
  const done2 = runDarwinCli({ cwd, configPath, input: input2, output: output2, env });
  try {
    const frame = await bootedCustom;
    assert.doesNotMatch(frame, /Shift\+Tab mode/);
  } finally {
    input2.end();
    await done2;
  }
});
