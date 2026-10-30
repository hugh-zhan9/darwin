import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Gateway } from '../../src/gateway.mjs';

export const HANDOFF_SUMMARY = { goal: '完成原任务', progress: '已有上下文保留', changes: '见原会话修改', verification: '本地 fixture 验证', remaining: '交给下一 Agent 审查' };

/** Exercise a real source client against its caller's local model server. */
export async function verifyNativeHandoff({ source, sourceId, store, config }) {
  const original = { context: source.context, eventHandler: source.eventHandler, interactionHandler: source.interactionHandler, markRead: source.markRead };
  const targetId = source.id === 'codex' ? 'pi' : 'codex', sessions = new Map(), starts = [], cards = [];
  const target = {
    id: targetId, label: targetId, available: true, capabilities: { readOnly: true, steer: true },
    create: async cwd => { const row = { id: (targetId === 'codex' ? '' : targetId + ':') + randomUUID(), cwd, status: { type: 'idle' }, turns: [] }; sessions.set(row.id, row); return row; },
    read: async id => sessions.get(id), resume: async id => sessions.get(id), list: async () => ({ data: [...sessions.values()] }),
    start: async (id, input, accepted) => { const row = sessions.get(id), turn = { id: randomUUID(), status: 'inProgress', items: [] }; starts.push({ id, input }); row.status.type = 'active'; row.turns.push(turn); accepted(turn.id); return turn; },
    forget() {}, unsubscribe: async () => {}, close() {},
  };
  let n = 0;
  const gateway = new Gateway({ config: { ...config, ownerOpenId: config.ownerOpenId ?? 'fixture' }, store, agents: [source, target], log: () => {}, messenger: {
    send: async () => ({ messageId: `handoff-${++n}` }),
    card: async (destination, card) => { cards.push({ destination, card }); return { messageId: `handoff-${++n}`, receiptTarget: store.target(destination) }; },
    progress: async () => {}, finish: async () => {},
  } });
  try {
    const chat = store.route(sourceId) ?? store.target('dm-native-handoff'); assert.equal(chat.scope, 'private');
    store.select(chat, source.id); store.bind(chat, sourceId);
    await gateway.resume(sourceId); await gateway.read(sourceId);
    const scope = { type: 'private', chatId: chat.chatId, target: chat };
    await gateway.handoffs.prepare(scope, { sourceId, bindingRevision: store.sessionMetadata(sourceId).binding_revision }, { agent: targetId, task: '审查原会话的工作' });
    let row = store.handoffRecords()[0];
    const deadline = Date.now() + 15000;
    while (row.state === 'preparing' && Date.now() < deadline) { await delay(25); row = store.handoff(row.id); }
    await gateway.idle();
    assert.equal(row.state, 'ready', JSON.stringify(row));
    assert.deepEqual(row.summary, HANDOFF_SUMMARY); assert.equal(starts.length, 0);
    assert.equal(store.runRecord(row.summaryRunId).sessionId, sourceId);
    while ((await source.read(sourceId)).status.type !== 'idle' && Date.now() < deadline) await delay(25);
    await gateway.handoffs.start(scope, row.id, row.revision, { remaining: '用户修改后的交接事项', task: '只做独立审查' });
    row = store.handoff(row.id);
    assert.equal(row.state, 'started'); assert.equal(starts.length, 1); assert.notEqual(starts[0].id, sourceId);
    assert.match(starts[0].input[0].text, /用户修改后的交接事项/); assert.match(starts[0].input[0].text, /只做独立审查/);
    assert.ok(cards.some(({ card }) => card.body.elements.some(element => element.tag === 'form')));
    gateway.runs.finish(row.targetRunId, 'completed');
  } finally { for (const id of sessions.keys()) { const route = store.route(id); if (route) store.detach(route); } gateway.collaborations.close(); gateway.runs.close(); gateway.stopped = true; Object.assign(source, original); }
}
