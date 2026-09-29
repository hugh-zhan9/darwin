// Chat strings retain the private-chat interface; topics always carry an explicit destination.
export const chatOf = target => typeof target === 'string' ? target : target.chatId;
export const keyOf = target => JSON.stringify([chatOf(target), typeof target === 'string' ? '' : target.topicId]);
export const sameTarget = (a, b) => a != null && b != null && keyOf(a) === keyOf(b);
export const targetParams = target => typeof target === 'string' ? { chatId: target } : target;
