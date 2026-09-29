import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionEntry, sessionStatus, turnStatus, nextAction } from '../src/presentation.mjs';

test('history labels separate original title, saved session state and copyable identity', () => {
  const entry = sessionEntry({ id: 'id', name: 'Respond to greeting', status: { type: 'notLoaded' } }, 0);
  assert.match(entry, /1\. 标题（原文）：Respond to greeting/);
  assert.match(entry, /会话状态：未接入（历史已保存，恢复后可继续）/);
  assert.match(entry, /会话 ID：id/);
  assert.doesNotMatch(entry, /notLoaded/);
  assert.match(sessionEntry({ id: 'id', preview: '用户实际说过的话', status: { type: 'idle' } }, 1), /内容摘要（原文）：用户实际说过的话/);
  assert.match(sessionEntry({ id: 'id' }, 0), /标题：暂无\n会话状态：状态暂不明确/);
});

test('waiting states stay distinct from running, idle, errors and completed turns', () => {
  assert.match(sessionStatus({ type: 'idle' }), /没有任务执行/);
  assert.equal(sessionStatus({ type: 'active' }), '正在执行任务');
  assert.equal(sessionStatus({ type: 'active', activeFlags: ['waitingOnApproval', 'waitingOnUserInput'] }), '等待你批准操作；等待你回答问题');
  assert.match(sessionStatus({ type: 'systemError' }), /异常/);
  assert.equal(sessionStatus({ type: 'futureState' }), '状态暂不明确');
  assert.deepEqual(['completed', 'interrupted', 'failed', 'inProgress'].map(turnStatus), ['已完成', '已停止', '执行失败', '执行中']);
});

test('next step does not suggest steering Claude or starting before resuming history', () => {
  assert.equal(nextAction({ id: 'id', status: { type: 'notLoaded' } }, true), '继续此会话：/resume id');
  const active = { status: { type: 'active' } };
  assert.match(nextAction(active, true), /补充要求/);
  assert.doesNotMatch(nextAction(active, false), /补充要求/);
  assert.match(nextAction({ status: { type: 'active', activeFlags: ['waitingOnApproval'] } }, true), /审批或问题提示/);
});
