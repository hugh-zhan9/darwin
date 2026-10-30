import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Gateway } from '../../src/gateway.mjs';

export function collaborationReply(prompt) {
  const snapshot = [...prompt.matchAll(/"snapshotId":"([a-f0-9]{64})"/g)].at(-1)?.[1];
  return prompt.includes('你是独立审查者') && snapshot ? JSON.stringify({ snapshotId: snapshot, verdict: 'pass', summary: 'Local fixture reviewed exact supplied version.', findings: [] }) : 'Native collaboration fixture: proposed plan and verification evidence.';
}
export async function verifyNativeCollaboration({ source, store, config, execute = false, discussionMode = 'independent', firstSpeaker = 'codex', followup = false }) {
  const original = { context: source.context, eventHandler: source.eventHandler, interactionHandler: source.interactionHandler, markRead: source.markRead, markInspect: source.markInspect };
  const backend = source.id === 'codex' ? 'claude' : 'codex', sessions = new Map();
  const peer = { id: backend, label: backend, available: true, capabilities: { inspect: true, readOnly: true, steer: false },
    async create(cwd) { const row = { id: (backend === 'codex' ? '' : 'claude:') + randomUUID(), cwd, status: { type: 'idle' }, turns: [] }; sessions.set(row.id, row); return row; },
    async read(id) { return sessions.get(id); }, async resume(id) { return sessions.get(id); }, async list() { return { data: [...sessions.values()] }; },
    async start(id, input, accepted) {
      const row = sessions.get(id), turn = { id: randomUUID(), status: 'inProgress', items: [] }; row.status.type = 'active'; row.turns.push(turn); accepted(turn.id);
      void (async () => { await delay(1); const reply = collaborationReply(input[0].text); turn.items.push({ type: 'agentMessage', text: reply }); await peer.eventHandler({ type: 'message', sessionId: id, runId: turn.id, text: reply }); row.status.type = 'idle'; turn.status = 'completed'; await peer.eventHandler({ type: 'completed', sessionId: id, runId: turn.id, status: 'completed' }); })();
      return turn;
    }, forget() {}, async unsubscribe() {}, async close() {},
  };
  let sequence = 0; const cards = [], updates = [];
  const gateway = new Gateway({ config: { ...config, ownerOpenId: config.ownerOpenId ?? 'fixture' }, store, agents: [source, peer], log() {}, messenger: {
    async send(target) { return { messageId: `om_collab_${++sequence}`, receiptTarget: store.target(target) }; },
    async openTopic(chatId, rootMessageId) { return { ...(typeof chatId === 'object' ? chatId : {}), chatId: typeof chatId === 'string' ? chatId : chatId.chatId, rootMessageId, topicId: `topic_${rootMessageId}` }; },
    async card(target, card) { const result = { messageId: `om_collab_${++sequence}`, receiptTarget: store.target(target) }; cards.push({ target, card, ...result }); return result; },
    async updateCard(target, messageId, card) { updates.push({ target, messageId, card }); return { messageId, receiptTarget: store.target(target) }; }, async progress() {}, async finish() {},
  } });
  const until = async check => { const end = Date.now() + 20000; while (Date.now() < end) { if (await check()) return; await delay(25); } throw new Error('native collaboration timed out: ' + JSON.stringify(store.collaborationRecords().map(row => ({ state: row.state, stage: row.stage, error: row.error })))); };
  try {
    const chat = 'native-collaboration-' + randomUUID();
    const scope = { type: 'private', chatId: chat, target: chat };
    const row = await gateway.collaborations.create(scope, Object.keys(config.projects)[0], 'Discuss a small change, then verify the existing fixture.', { discussionMode, firstSpeaker });
    await until(() => store.collaboration(row.id).state === 'awaiting_plan'); await gateway.idle();
    const discussion = store.collaboration(row.id);
    const other = firstSpeaker === 'codex' ? 'claude' : 'codex';
    assert.equal(discussion.discussionMode, discussionMode);
    assert.deepEqual(discussion.transcript.map(entry => entry.backend), [firstSpeaker, other, firstSpeaker, other, firstSpeaker]);
    if (followup) {
      await gateway.collaborations.command(discussion.target, 'Based on those findings, propose a solution design.', { senderId: gateway.config.ownerOpenId });
      await until(() => store.collaboration(row.id).state === 'awaiting_plan'); await gateway.idle();
      const continued = store.collaboration(row.id);
      assert.equal(continued.requirementRevision, 2); assert.equal(continued.discussionContext, discussion.plan);
      assert.equal(continued.discussionMode, discussionMode); assert.equal(continued.firstSpeaker, firstSpeaker);
      assert.deepEqual(continued.transcript.filter(entry => entry.round === continued.discussionRound).map(entry => entry.backend), [firstSpeaker, other, firstSpeaker, other, firstSpeaker]);
    }
    assert.equal(store.collaborationMembers(row.id).filter(member => member.mode === 'write').length, 0);
    await gateway.collaborations.approve(scope, row.id, store.collaboration(row.id).revision, execute ? source.id : peer.id, 'User-approved complete fixture plan');
    await until(() => ['completed', 'paused', 'unknown'].includes(store.collaboration(row.id).state)); await gateway.idle();
    const done = store.collaboration(row.id);
    assert.equal(done.state, 'completed', done.error);
    assert.equal(done.review.snapshotId, done.reviewSnapshot.id);
    assert.ok(updates.length > 3); assert.equal(cards.filter(item => item.card.header.title.content === '协作状态').length, 1);
    assert.ok(store.runRecords().filter(run => run.collaborationId === row.id).every(run => run.executionEnded && run.turnId));
  } finally { gateway.collaborations.close(); gateway.runs.close(); gateway.stopped = true; Object.assign(source, original); }
}
