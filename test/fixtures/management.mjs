import { mkdtempSync, realpathSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../../src/store.mjs';
import { Gateway } from '../../src/gateway.mjs';

export function managementFixture(t, overrides = {}) {
  const dir = realpathSync(mkdtempSync('/tmp/god-management-')), other = join(dir, 'other'); mkdirSync(other);
  const config = { ownerOpenId: 'owner', botOpenId: 'bot', projects: { p: dir, q: other }, maxConcurrentRuns: 2, maxConcurrentPerAgent: 1, ...overrides };
  const store = new Store(join(dir, 'state'), config), threads = new Map(), calls = [], output = [], updates = [];
  let message = 0;
  const agents = ['codex', 'claude', 'pi'].map(id => ({
    id, label: id, available: true, capabilities: { steer: id !== 'claude', readOnly: id !== 'claude', inspect: id !== 'pi' },
    create: async (cwd, mode = 'write') => {
      calls.push({ method: 'create', backend: id, mode });
      const thread = { id: (id === 'codex' ? '' : id + ':') + randomUUID(), cwd, status: { type: 'idle' }, turns: [], preview: '' };
      threads.set(thread.id, thread); if (mode === 'read') store.markReadThread(thread.id); return thread;
    },
    list: async (cwd, cursor) => { const rows = [...threads.values()].filter(row => row.cwd === cwd && (row.id.includes(':') ? row.id.split(':')[0] : 'codex') === id), offset = Number(cursor ?? 0); return { data: rows.slice(offset, offset + 3), nextCursor: rows.length > offset + 3 ? String(offset + 3) : null }; },
    read: async key => { calls.push({ method: 'read', id: key }); if (!threads.has(key)) throw Error('missing'); return threads.get(key); },
    resume: async key => { calls.push({ method: 'resume', id: key }); return threads.get(key); },
    start: async (key, input, accepted) => {
      calls.push({ method: 'start', id: key, input });
      const thread = threads.get(key), turn = { id: randomUUID(), status: 'inProgress', items: [] };
      thread.turns.push(turn); thread.status.type = 'active'; accepted?.(turn.id); return turn;
    },
    interrupt: async (key, turnId) => { calls.push({ method: 'interrupt', id: key, turnId }); },
    interruptAndWait: async (key, turnId) => { calls.push({ method: 'interruptAndWait', id: key, turnId }); const row = threads.get(key); row.status.type = 'idle'; row.turns.at(-1).status = 'interrupted'; },
    steer: async (key, turnId, input, accepted) => { calls.push({ method: 'steer', id: key, turnId, input }); accepted?.(turnId); }, unsubscribe: async () => {}, forget() {}, close() {}, respond: async () => {},
  }));
  const push = async (kind, target, value, valid) => {
    if (valid && !valid()) throw Error('invalid target');
    const result = { messageId: 'message-' + ++message, receiptTarget: store.target(target) };
    output.push({ ...result, kind, target, ...(kind === 'card' ? { card: value } : { text: value }) }); return result;
  };
  const messenger = {
    send: (target, value, valid) => push('text', target, value, valid), card: (target, value, valid) => push('card', target, value, valid),
    updateCard: async (target, messageId, card, valid) => {
      if (valid && !valid()) throw Error('invalid target');
      const original = output.find(row => row.kind === 'card' && row.messageId === messageId);
      if (!original || JSON.stringify(original.target) !== JSON.stringify(target)) throw Error('invalid card destination');
      updates.push({ target, messageId, card }); original.card = card; return { messageId, receiptTarget: store.target(target) };
    },
    openTopic: async (chatId, rootMessageId) => ({ ...store.target(chatId,'group'), rootMessageId, topicId: 'topic-' + rootMessageId }),
    progress: async () => {}, finish: async () => {}, acknowledge: async () => {}, approval: async target => ({ messageId: 'approval', receiptTarget: store.target(target) }),
  };
  const gateway = new Gateway({ config, store, agents, messenger, log: () => {} });
  const owner = { senderId: 'owner', chatType: 'p2p' };
  const input = (text, target = 'dm', context = owner) => gateway.dispatch(target, text, { ...(typeof target === 'object' ? { topicId: target.topicId, rootMessageId: target.rootMessageId } : {}), ...context });
  const groupScope = { type: 'group', chatId: 'group', target: store.target('group','group') }, dmScope = { type: 'private', chatId: 'dm', target: store.target('dm') };
  const add = (backend = 'codex', project = 'p', mode = 'write') => agents.find(a => a.id === backend).create(config.projects[project], mode);
  const bindTopic = (thread, chatId = 'group', mode = 'write') => {
    store.bindGroup(chatId, 'p'); const target = store.target({ chatId, topicId: randomUUID(), rootMessageId: randomUUID() });
    store.createTopic(target, mode, thread.id.includes(':') ? thread.id.split(':')[0] : 'codex'); store.bind(target, thread.id); return target;
  };
  const card = () => output.findLast(row => row.kind === 'card');
  const buttons = item => {
    const result = [];
    const walk = value => { if (!value || typeof value !== 'object') return; if (value.tag === 'button') result.push(value); Object.values(value).forEach(child => Array.isArray(child) ? child.forEach(walk) : walk(child)); };
    walk(item.card); return result;
  };
  const click = async (label, form = {}, item = card(), overrides = {}) => {
    const button = buttons(item).find(button => button.text.content === label);
    if (!button) throw Error('button not found: ' + label);
    const event = { operator: { open_id: 'owner' }, context: { open_chat_id: typeof item.target === 'string' ? item.target : item.target.chatId, open_message_id: item.messageId }, action: { value: button.behaviors[0].value, form_value: form }, ...overrides };
    await gateway.receiveCard(event); await gateway.idle(); return event;
  };
  const complete = async (id, text = '完成', status = 'completed') => {
    const thread = threads.get(id), turn = thread.turns.at(-1), agent = gateway.agentFor(id);
    thread.preview = text; turn.items.push({ type: 'agentMessage', text });
    await agent.eventHandler({ type: 'message', sessionId: id, runId: turn.id, text });
    thread.status.type = 'idle'; turn.status = status;
    await agent.eventHandler({ type: 'completed', sessionId: id, runId: turn.id, status });
  };
  t.after(async () => { gateway.runs.close(); await gateway.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, config, store, threads, calls, output, updates, agents, messenger, gateway, owner, input, add, bindTopic, card, click, buttons, complete, groupScope, dmScope };
}
