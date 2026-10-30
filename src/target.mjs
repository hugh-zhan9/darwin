// Legacy values are accepted only by this explicit compatibility codec. Identity is instance-owned.
export const legacyIdentity = Object.freeze({ channel: 'feishu', accountId: 'legacy' });
export function normalizeTarget(value, identity = legacyIdentity, scope, lookup = false) {
  if (typeof value === 'string') value = { ...identity, scope: scope ?? 'private', chatId: value };
  else if (value && !value.channel && !value.accountId && (value.topicId || scope === 'group')) value = { ...identity, ...value, scope: 'group' };
  if (!value || typeof value !== 'object' || !['channel', 'accountId', 'chatId'].every(key => typeof value[key] === 'string' && value[key].length > 0) || !['private', 'group'].includes(value.scope)) throw new Error('渠道目标身份无效。');
  if (!lookup && Boolean(value.rootMessageId) !== Boolean(value.topicId)) throw new Error('话题与根消息必须成对。');
  if (value.topicId !== undefined && typeof value.topicId !== 'string' || value.rootMessageId !== undefined && typeof value.rootMessageId !== 'string') throw new Error('话题身份无效。');
  return { channel: value.channel, accountId: value.accountId, scope: value.scope, chatId: value.chatId, ...(value.topicId ? { topicId: value.topicId } : {}), ...(value.rootMessageId ? { rootMessageId: value.rootMessageId } : {}) };
}
export const isPrivateTarget = value => normalizeTarget(value).scope === 'private';
export const isGroupTarget = value => normalizeTarget(value).scope === 'group';
export const chatOf = value => normalizeTarget(value).chatId;
export const rootTarget = (value, identity = legacyIdentity, scope) => { const { topicId, rootMessageId, ...root } = normalizeTarget(value, identity, scope); return root; };
export const keyOf = value => { const t = normalizeTarget(value,legacyIdentity,undefined,true); return JSON.stringify([t.channel, t.accountId, t.scope, t.chatId, t.topicId ?? '']); };
export const sameTarget = (a, b) => a != null && b != null && keyOf(a) === keyOf(b);
export const sameChat = (a, b) => a != null && b != null && keyOf(rootTarget(a)) === keyOf(rootTarget(b));
export const targetParams = value => { const t = normalizeTarget(value); return { chatId: t.chatId, ...(t.topicId ? { topicId: t.topicId, rootMessageId: t.rootMessageId } : {}) }; };
export function messageKey(id, identity = legacyIdentity) {
  if (typeof id !== 'string' || !id) throw new Error('消息身份无效。');
  if (id.startsWith('message:')) { const values = JSON.parse(id.slice(8)); if (!Array.isArray(values) || values.length !== 3 || values.some(v => typeof v !== 'string' || !v)) throw new Error('消息身份无效。'); return id; }
  return 'message:' + JSON.stringify([identity.channel, identity.accountId, id]);
}
export function nativeMessageId(id, identity) {
  if (!id.startsWith('message:')) return id;
  const [channel, accountId, native] = JSON.parse(messageKey(id).slice(8));
  if (channel !== identity.channel || accountId !== identity.accountId) throw new Error('消息不属于此渠道账号。');
  return native;
}

export const sameAccount = (a,b) => { const x=normalizeTarget(a),y=normalizeTarget(b); return x.channel===y.channel && x.accountId===y.accountId; };
