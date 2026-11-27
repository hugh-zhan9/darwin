import { normalizeTarget, messageKey, nativeMessageId, legacyIdentity } from '../target.mjs';

export function isChannelOwner(config, senderId, targetOrChannel) {
  const channel = typeof targetOrChannel === 'string' ? targetOrChannel : targetOrChannel?.channel;
  if (channel === 'telegram') {
    const owner = config.channels?.telegram?.ownerChatId;
    return Boolean(owner) && String(senderId) === String(owner);
  }
  return senderId === config.ownerOpenId;
}

const inbound = new WeakSet();
export function channelMessage(identity, fields) {
  const target = Object.freeze(normalizeTarget(fields.target));
  if (typeof fields.text !== 'string' || typeof fields.senderId !== 'string' || !fields.senderId) throw new Error('规范消息缺少正文或发送者身份。');
  if (target.channel !== identity.channel || target.accountId !== identity.accountId) throw new Error('入站消息渠道身份不匹配。');
  const message = { ...fields, createdAt: fields.createdAt ?? null, imageKeys: Object.freeze([...(fields.imageKeys ?? [])]), files: Object.freeze((fields.files ?? []).map(file => Object.freeze({...file}))), channel: identity.channel, accountId: identity.accountId, target, chatId: target.chatId, chatType: target.scope === 'private' ? 'p2p' : 'group', topicId: fields.topicId ?? target.topicId, rootMessageId: fields.rootMessageId ?? target.rootMessageId,
    platformMessageId: nativeMessageId(fields.messageId,identity), messageId: messageKey(fields.messageId,identity) };
  inbound.add(message); return Object.freeze(message);
}
export const isChannelMessage = value => !!value && inbound.has(value);
export class Channels {
  constructor(adapters, identity = legacyIdentity) {
    this.identity = Object.freeze({ ...identity }); this.adapters = new Map();
    for (const adapter of adapters) this.register(adapter);
  }
  register(adapter) {
    if (![adapter?.channel, adapter?.accountId].every(value => typeof value === 'string' && value)) throw new Error('渠道账号身份无效。');
    const key = JSON.stringify([adapter.channel, adapter.accountId]);
    if (this.adapters.has(key)) throw new Error('重复渠道账号。');
    this.adapters.set(key, adapter);
    return adapter;
  }
  unregister(channel, accountId) { return this.adapters.delete(JSON.stringify([channel, accountId])); }
  isOwner(target, senderId) {
    if (typeof senderId !== 'string' || !senderId) return false;
    const t = normalizeTarget(target, this.identity);
    const adapter = this.adapters.get(JSON.stringify([t.channel, t.accountId]));
    return adapter?.isOwner?.(t, senderId) === true;
  }
  hasIdentity(identity) { return this.adapters.has(JSON.stringify([identity.channel,identity.accountId])); }
  accepts(target) { const t = normalizeTarget(target); return this.adapters.has(JSON.stringify([t.channel,t.accountId])); }
  adapter(target, capability) {
    const t = normalizeTarget(target,this.identity), a = this.adapters.get(JSON.stringify([t.channel,t.accountId]));
    if (!a) throw new Error('渠道账号未配置。');
    if (capability && !a.capabilities?.[capability]) throw new Error(`渠道不支持 ${capability}。`);
    return [a,t];
  }
  call(method,target,args,capability) { const [a,t] = this.adapter(target,capability); if (typeof a[method] !== 'function') throw new Error(`渠道不支持 ${method}。`); return a[method](t,...args); }
  send(t,...a) { return this.call('send',t,a); }
  card(t,...a) { return this.call('card',t,a,'cards'); }
  updateCard(t,...a) { this.adapter(t,'cards'); return this.call('updateCard',t,a,'update'); }
  sendFile(t,...a) { return this.call('sendFile',t,a,'files'); }
  approval(t,...a) { return this.call('approval',t,a,'cards'); }
  progress(t,...a) { return this.call('progress',t,a,'update'); }
  finish(t,...a) { return this.call('finish',t,a); }
  openTopic(t,...a) { return this.call('openTopic',normalizeTarget(t,this.identity,'group'),a,'topics'); }
  messageAdapter(id,capability) { const [channel,accountId] = JSON.parse(messageKey(id,this.identity).slice(8)); return this.adapter({channel,accountId,scope:'private',chatId:'resource'},capability)[0]; }
  acknowledge(id) { return this.messageAdapter(id,'reactions').acknowledge(id); }
  downloadImages(id,...args) { return this.messageAdapter(id,'resourceRead').downloadImages(id,...args); }
  downloadFiles(id,...args) { return this.messageAdapter(id,'resourceRead').downloadFiles(id,...args); }
}

const callbacks = new WeakSet();
export function channelCallback(identity, fields) {
  if (!fields.origin || !['chatId','messageId','actorId'].every(key => typeof fields.origin[key] === 'string' && fields.origin[key])) throw new Error('回调来源身份无效。');
  const origin = Object.freeze({ ...fields.origin, ...identity });
  const result = { origin, action: Object.freeze({ value: Object.freeze({...fields.action?.value}) }), form: Object.freeze({...fields.form}) }; callbacks.add(result); return Object.freeze(result);
}
export const isChannelCallback = event => !!event && callbacks.has(event);
