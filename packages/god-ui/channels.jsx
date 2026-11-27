import React, {useEffect, useState} from 'react';
import {api} from './api.mjs';
import {Dialog} from './components.jsx';

const states = {
  connected: '已连接', disabled: '已禁用', planned: '规划中', not_started: '未启动',
  connecting: '连接中', reconnecting: '重新连接中', closed: '已关闭', stopped: '已停止',
  not_registered: '适配器未注册', probe_failed: '探测失败', unknown: '未知'
};
const capabilities = {cards: '卡片', update: '编辑更新', files: '文件', resourceRead: '附件读取', topics: '话题'};

export function ChannelsPage() {
  const [channels, setChannels] = useState(null), [error, setError] = useState(null);
  const [testing, setTesting] = useState(null), [probes, setProbes] = useState({});
  const [editing, setEditing] = useState(null), [saving, setSaving] = useState(false), [saveError, setSaveError] = useState(null);
  const [warning, setWarning] = useState(null);
  useEffect(() => {
    let live = true;
    api('/channels').then(({channels}) => { if (live) setChannels(channels); }).catch(e => { if (live) setError(e); });
    return () => { live = false; };
  }, []);

  async function testChannel(channel) {
    setTesting(channel);
    try {
      const result = await api('/channels/test', {channel});
      setProbes(previous => ({...previous, [channel]: result}));
      if (result.ok) setChannels(previous => previous.map(item => item.id === channel ? {...item, status: result.status} : item));
    } catch (e) { setProbes(previous => ({...previous, [channel]: {error: e.message}})); }
    finally { setTesting(null); }
  }

  async function saveConfig(e) {
    e.preventDefault();
    const {enabled, accountId, ownerChatId, allowedGroupIds, botToken, apiBase} = e.currentTarget.elements;
    setSaving(true);
    setSaveError(null);
    try {
      const result = await api('/channels/config', {channel: 'telegram', enabled: enabled.checked,
        accountId: accountId.value.trim(), ownerChatId: ownerChatId.value.trim(),
        allowedGroupIds: allowedGroupIds.value.split(',').map(id => id.trim()).filter(Boolean),
        botToken: botToken.value.trim(), apiBase: apiBase.value.trim()});
      setChannels(result.channels);
      setProbes(previous => ({...previous, telegram: null}));
      setWarning(result.warning);
      setEditing(null);
    } catch (e) { setSaveError(e); }
    finally { setSaving(false); }
  }

  return <>
    <header className="page-head"><div><small>CONNECTIONS</small><h1>多渠道</h1><p>查看消息渠道的连接状态、账号和可用能力。</p></div></header>
    {error && <p className="alert" role="alert">{error.message}</p>}
    {warning && <p className="alert" role="alert">{warning}</p>}
    {!channels && !error && <p role="status" className="subtle">正在读取渠道状态…</p>}
    <section className="channel-grid" aria-label="渠道状态">
      {channels?.map(channel => {
        const probe = probes[channel.id];
        return <article className="channel-card" key={channel.id}>
          <header className="row between">
            <div className="row"><span className={'channel-mark ' + channel.id} aria-hidden="true">{channel.name.slice(0, 1)}</span><h2>{channel.name}</h2></div>
            <span className={'status ' + (channel.status === 'connected' ? 'success' : channel.status === 'reconnecting' ? 'attention' : 'neutral')}>{states[channel.status] ?? channel.status}</span>
          </header>
          <p>{channel.note}</p>
          <dl className="channel-meta">
            <div><dt>通信协议</dt><dd>{channel.protocol}</dd></div>
            <div><dt>账号 ID</dt><dd><code>{channel.accountId ?? '未配置'}</code></dd></div>
            <div><dt>Owner</dt><dd>{channel.ownerConfigured ? '已配置' : '未配置'}</dd></div>
          </dl>
          <div className="chips" aria-label="渠道能力">{Object.entries(capabilities).map(([id, label]) =>
            <span className={'cap-chip' + (channel.capabilities[id] ? ' enabled' : '')} key={id} title={channel.capabilities[id] ? '支持' : '不支持'}>{label}</span>)}</div>
          <div className="channel-env subtle">环境变量 · {channel.requiredEnv.length ? channel.requiredEnv.map(name => <code key={name}>{name}</code>) : '待定'}</div>
          {(channel.id === 'telegram' || (channel.enabled && channel.implemented)) && <footer>
            <div className="row">
              {channel.id === 'telegram' && <button disabled={testing === channel.id} onClick={() => { setSaveError(null); setEditing(channel); }}>配置</button>}
              {channel.enabled && channel.implemented && <button disabled={testing !== null} onClick={() => testChannel(channel.id)}>{testing === channel.id ? '正在探测…' : '测试连通'}</button>}
            </div>
            {channel.enabled && channel.implemented && probe && <p role={probe.ok ? 'status' : 'alert'} className={probe.ok ? 'subtle' : 'alert'}>
              {probe.error ?? (probe.ok ? '探测完成 · ' : '探测未通过 · ') + (states[probe.status] ?? probe.status)}
              {probe.bot?.username && <> · @{probe.bot.username}</>}
            </p>}
          </footer>}
        </article>;
      })}
    </section>
    <details className="panel channel-config">
      <summary>配置示例 · config.json 与 .env</summary>
      <p>在 <code>config.json</code> 设置非敏感选项。Bot 凭据仅存于本机 <code>.env</code>，不要提交到仓库。</p>
      <pre>{`{
  "channels": {
    "telegram": { "enabled": true, "accountId": "default", "ownerChatId": "123456789" },
    "qq": { "enabled": false },
    "wechat": { "enabled": false }
  }
}`}</pre>
      <pre>TELEGRAM_BOT_TOKEN=你的机器人令牌</pre>
      <p>将 Telegram 的 <code>ownerChatId</code> 替换为你的私聊 ID，重启 Darwin 后测试连通。</p>
      <p>QQ 与微信尚未实现，请保持关闭。QQ 预留 <code>QQ_BOT_APP_ID</code> 和 <code>QQ_BOT_CLIENT_SECRET</code>，微信凭据待定。</p>
    </details>
    {editing && <Dialog title="配置 Telegram 渠道" close={() => setEditing(null)} busy={saving}>
      {saveError && <p className="alert" role="alert">{saveError.message}</p>}
      <form className="dialog-form" onSubmit={saveConfig}>
        <label className="check"><input type="checkbox" name="enabled" defaultChecked={editing.enabled}/>启用 Telegram 渠道</label>
        <label>账号 ID<input name="accountId" required defaultValue={editing.accountId ?? 'default'}/></label>
        <label>Owner 私聊 ID<input name="ownerChatId" placeholder="填写你的 Telegram Chat ID" defaultValue={editing.ownerChatId}/></label>
        <label>允许的群 ID（逗号分隔，可选）<input name="allowedGroupIds" defaultValue={editing.allowedGroupIds?.join(', ')}/></label>
        <label>Bot Token<input name="botToken" type="password" autoComplete="new-password"
          placeholder={editing.tokenConfigured ? '已配置，留空保持不变' : '填入 TELEGRAM_BOT_TOKEN，将写入本机 .env'}/></label>
        <details><summary>高级设置</summary><label>API Base（可选）<input name="apiBase" type="url" defaultValue={editing.apiBase}/></label></details>
        <footer><button className="primary">保存配置</button></footer>
      </form>
    </Dialog>}
  </>;
}
