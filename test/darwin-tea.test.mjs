import assert from 'node:assert/strict';
import test from 'node:test';
import { runTea } from '../src/darwin-tea.mjs';

const question = '是否应当启用共享缓存？';

test('runs two independent rounds in parallel and keeps objections in Markdown', async () => {
  const names = ['务实推进视角', '审慎反方视角'];
  const first = ['建议启用共享缓存，依据 `src/cache.mjs`。', '反对启用共享缓存，依据 `src/session.mjs`。'];
  const second = ['认同风险，但可以复用隔离层。', '仍然反对，隔离层不覆盖共享会话。'];
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const calls = [];
  const progress = [];
  const resultPromise = runTea({
    question, cwd: '/work', onProgress: event => progress.push(event.round),
    createSession: () => assert.fail('custom runner should take precedence'),
    async runPerspective(perspective, prompt, { round }) {
      calls.push({ name: perspective.name, prompt, round });
      await gates[round - 1].promise;
      return (round === 1 ? first : second)[names.indexOf(perspective.name)];
    },
  });

  await Promise.race([resultPromise, new Promise(resolve => setImmediate(resolve))]);
  assert.deepEqual(calls.map(({ name, round }) => [name, round]), names.map(name => [name, 1]));
  for (const { prompt } of calls) {
    assert.ok(prompt.includes(question));
    assert.match(prompt, /文件路径/);
    assert.doesNotMatch(prompt, /src\/(cache|session)\.mjs/);
  }
  gates[0].resolve();

  await Promise.race([resultPromise, new Promise(resolve => setImmediate(resolve))]);
  assert.deepEqual(calls.slice(2).map(({ name, round }) => [name, round]), names.map(name => [name, 2]));
  for (const [index, { prompt }] of calls.slice(2).entries()) {
    assert.ok(prompt.includes(first[1 - index]));
    assert.match(prompt, /核心分歧/);
  }
  gates[1].resolve();

  const result = await resultPromise;
  assert.deepEqual(progress, [1, 2]);
  assert.equal(result.question, question);
  assert.equal(result.partial, false);
  assert.deepEqual(result.perspectives, names.map((name, index) => ({
    name, round1: first[index], round2: second[index],
  })));
  assert.ok(result.markdown.startsWith(`# 茶话：${question}\n`));
  for (const text of [...first, ...second]) assert.ok(result.markdown.includes(text));
  assert.match(result.markdown, /## 汇总提示\n\n.*\/alt/);
  assert.doesNotMatch(result.markdown, /"round[12]"|```json/);
});

test('keeps the surviving first-round view when its peer fails', async () => {
  const calls = [];
  const result = await runTea({ question, runPerspective({ name }, _prompt, { round }) {
    calls.push(round);
    if (name === '审慎反方视角') throw new Error('模型不可用');
    return '先在网关保留本地缓存。';
  } });
  assert.deepEqual(calls, [1, 1]);
  assert.equal(result.partial, true);
  assert.deepEqual(result.perspectives[1], {
    name: '审慎反方视角', round1: '', round2: '', error: '模型不可用',
  });
  assert.match(result.markdown, /不完整/);
  assert.match(result.markdown, /先在网关保留本地缓存/);
});

test('keeps both first-round views and the surviving cross-question when round two fails', async () => {
  const result = await runTea({ question, async runPerspective({ name }, _prompt, { round }) {
    if (round === 2 && name === '务实推进视角') throw new Error('交锋失败');
    return round === 1 ? `${name}的原始观点` : '基于现有文件，我仍反对。';
  } });
  assert.equal(result.partial, true);
  assert.equal(result.perspectives[0].error, '交锋失败');
  assert.match(result.markdown, /务实推进视角的原始观点/);
  assert.match(result.markdown, /审慎反方视角的原始观点/);
  assert.match(result.markdown, /我仍反对/);
});

test('rejects a blank question before calling a perspective', async () => {
  await assert.rejects(runTea({ question: ' \n ', runPerspective: () => assert.fail('unexpected dispatch') }), /question/);
});

test('aborts a stalled perspective without dropping the completed one', async () => {
  const controller = new AbortController();
  const late = Promise.withResolvers();
  const calls = [];
  const pending = runTea({ question, signal: controller.signal, runPerspective({ name }, _prompt, { round, signal }) {
    calls.push({ round, signal });
    return name === '务实推进视角' ? '先改网关。' : late.promise;
  } });

  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  const result = await Promise.race([pending, new Promise(resolve => setImmediate(resolve))]);
  late.resolve('迟到的观点');
  assert.ok(result, 'abort should settle even if the perspective ignores the signal');
  assert.deepEqual(calls, [{ round: 1, signal: controller.signal }, { round: 1, signal: controller.signal }]);
  assert.equal(result.partial, true);
  assert.equal(result.perspectives[0].round1, '先改网关。');
  assert.equal(result.perspectives[1].round1, '');
  assert.match(result.markdown, /已中断/);
  assert.doesNotMatch(result.markdown, /迟到的观点/);
});

test('does not dispatch work when the signal is already aborted', async () => {
  const dispatched = [];
  const result = await runTea({ question, signal: AbortSignal.abort(), runPerspective(perspective) {
    dispatched.push(perspective);
    return '不应该出现。';
  } });
  assert.deepEqual(dispatched, []);
  assert.equal(result.partial, true);
});

test('uses independent read-only Pi sessions for custom perspectives', async () => {
  const perspectives = [
    { name: '存储', focus: '看缓存接口' }, { name: '会话', focus: '找会话隔离风险' },
  ];
  const sessions = [];
  const result = await runTea({ question, cwd: '/work', perspectives, async createSession(options) {
    const index = sessions.length;
    const session = { options, prompts: [], disposed: false };
    sessions.push(session);
    return {
      async prompt(prompt) { session.prompts.push(prompt); },
      getLastAssistantText() {
        return session.prompts.length === 1 ? `${perspectives[index].name}的代码依据` : `${perspectives[index].name}的反对理由`;
      },
      dispose() { session.disposed = true; },
    };
  } });
  assert.equal(result.partial, false);
  assert.equal(sessions.length, 2);
  for (const [index, session] of sessions.entries()) {
    const { name, focus } = perspectives[index];
    const peer = perspectives[1 - index].name;
    assert.deepEqual(Object.keys(session.options).sort(), ['cwd', 'readOnly', 'systemPrompt']);
    assert.equal(session.options.cwd, '/work');
    assert.equal(session.options.readOnly, true);
    assert.ok(session.options.systemPrompt.includes(focus));
    assert.equal(session.prompts.length, 2);
    assert.ok(session.prompts[1].includes(`${peer}的代码依据`));
    assert.deepEqual(result.perspectives[index], { name, round1: `${name}的代码依据`, round2: `${name}的反对理由` });
    assert.equal(session.disposed, true);
  }
});
