import { telegramCapabilities } from './telegram.mjs';

const plannedCapabilities = Object.freeze({ cards: false, update: false, files: false, reactions: false, resourceRead: false, topics: false });
export const CHANNEL_SPECS = Object.freeze({
  feishu: { name: '飞书', protocol: 'WebSocket', status: 'implemented', requiredEnv: ['FEISHU_APP_SECRET'],
    capabilities: { cards: true, update: true, files: true, reactions: true, resourceRead: true, topics: true }, note: '支持飞书交互卡片、附件和话题。' },
  telegram: { name: 'Telegram', protocol: 'Bot API long polling', status: 'implemented', requiredEnv: ['TELEGRAM_BOT_TOKEN'],
    capabilities: telegramCapabilities, note: '卡片以纯文本和行内按钮呈现，不支持话题。' },
  qq: { name: 'QQ', protocol: 'Bot API Gateway', status: 'planned', requiredEnv: ['QQ_BOT_APP_ID', 'QQ_BOT_CLIENT_SECRET'],
    capabilities: plannedCapabilities, note: '尚未实现。' },
  wechat: { name: '微信', protocol: 'WeChat API', status: 'planned', requiredEnv: [],
    capabilities: plannedCapabilities, note: '尚未实现，接入凭据待定。' }
});

export function channelOverview(config, channels, env = process.env) {
  const adapters = [...(channels?.adapters.values() ?? [])];
  return Object.entries(CHANNEL_SPECS).map(([id, spec]) => {
    const adapter = adapters.find(item => item.channel === id);
    const settings = config.channels?.[id] ?? (id === 'feishu' ? config : {});
    const implemented = spec.status === 'implemented';
    const enabled = implemented && (settings.enabled ?? (id === 'feishu' || Boolean(adapter)));
    const ownerConfigured = Boolean(id === 'feishu' ? settings.ownerOpenId : id === 'telegram' && settings.ownerChatId);
    const configured = implemented && ownerConfigured && (id === 'feishu'
      ? Boolean(settings.appId && settings.botOpenId && (env.FEISHU_APP_SECRET || settings.appSecret))
      : Boolean(env.TELEGRAM_BOT_TOKEN));
    const accountId = adapter?.accountId ?? (id === 'feishu' ? settings.accountId ?? settings.appId ?? null
      : id === 'telegram' ? settings.accountId ?? 'default' : null);
    return { id, name: spec.name, implemented, enabled, configured,
      status: !implemented ? spec.status : !enabled ? 'disabled' : adapter?.connectionStatus() ?? 'not_started',
      capabilities: spec.capabilities, accountId, ownerConfigured, note: spec.note,
      protocol: spec.protocol, requiredEnv: spec.requiredEnv,
      ownerChatId: id === 'telegram' ? String(settings.ownerChatId ?? '') : undefined,
      allowedGroupIds: id === 'telegram' ? (settings.allowedGroupIds ?? []).map(String) : undefined,
      apiBase: id === 'telegram' ? (settings.apiBase ?? '') : undefined,
      tokenConfigured: id === 'telegram' ? Boolean(env.TELEGRAM_BOT_TOKEN) : Boolean(env.FEISHU_APP_SECRET || settings.appSecret) };
  });
}
