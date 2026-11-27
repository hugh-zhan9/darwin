/** Destinations are complete; a read-only topic locator is resolved through registered state first. */
export type ChannelTarget = { channel: string; accountId: string; scope: 'private' | 'group'; chatId: string } &
  ({ topicId: string; rootMessageId: string } | { topicId?: never; rootMessageId?: never });
export type TopicLocator = { channel: string; accountId: string; scope: 'private' | 'group'; chatId: string; topicId: string; rootMessageId?: string };
export type InboundMessage = { channel: string; accountId: string; target: ChannelTarget; messageId: string; platformMessageId: string; createdAt: string | null; senderId: string; chatType: 'p2p' | 'group'; text: string; imageKeys?: readonly string[]; files?: readonly { key: string; name: string }[]; mentioned?: boolean; topicId?: string; rootMessageId?: string };
export type CallbackOrigin = { channel: string; accountId: string; chatId: string; messageId: string; actorId: string; scope?: 'private' | 'group'; topicId?: string };
export type CardCallback = { origin: CallbackOrigin; action: { value?: Record<string, unknown> }; form: Record<string, unknown> };
export type MessageReceipt = { messageId: string; deliveryTarget?: ChannelTarget; receiptTarget?: ChannelTarget };
export type ChannelCapabilities = { cards: boolean; update: boolean; files: boolean; reactions: boolean; resourceRead: boolean; topics: boolean };
export interface Channel {
  channel: string; accountId: string; capabilities: ChannelCapabilities;
  isOwner?(target: ChannelTarget, senderId: string): boolean;
  send(target: ChannelTarget, text: string, valid?: () => boolean, signal?: AbortSignal): Promise<MessageReceipt>;
  card?(target: ChannelTarget, content: Record<string, unknown>, valid?: () => boolean, signal?: AbortSignal): Promise<MessageReceipt>;
  updateCard?(target: ChannelTarget, id: string, content: Record<string, unknown>, valid?: () => boolean, signal?: AbortSignal): Promise<MessageReceipt>;
  openTopic?(target: ChannelTarget, root: string, text: string): Promise<ChannelTarget>;
}
