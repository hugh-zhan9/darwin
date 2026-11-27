import React, {useEffect, useMemo, useRef, useState} from 'react';
import qrcode from './vendor/qrcode.mjs';
import {api} from './api.mjs';
import {Dialog} from './components.jsx';

const states = {
  connected: '已连接', disabled: '已禁用', planned: '规划中', not_started: '未启动',
  connecting: '连接中', reconnecting: '重新连接中', closed: '已关闭', stopped: '已停止',
  not_registered: '适配器未注册', probe_failed: '探测失败', unknown: '未知',
  disconnected: '未连接', waiting_for_scan: '待扫码', waiting_for_owner: '待本人确认', error: '连接异常'
};
const capabilities = {cards: '卡片', update: '编辑更新', files: '文件', resourceRead: '附件读取', topics: '话题'};
const pending = status => ['connecting', 'waiting_for_scan', 'waiting_for_owner'].includes(status);
const telegramCode = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;

export function telegramStartUrl(value, code) {
  if (!telegramCode(code) || typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.origin !== 'https://t.me' || url.username || url.password || url.hash || !/^\/[A-Za-z][A-Za-z0-9_]{4,31}$/.test(url.pathname) ||
      url.searchParams.get('start') !== code || [...url.searchParams].length !== 1) return null;
    return url.href;
  } catch { return null; }
}

function wechatQr(value) {
  if (typeof value !== 'string' || value.length > 1024) return null;
  try {
    const url = new URL(value);
    const official = url.hostname === 'weixin.qq.com' || url.hostname.endsWith('.weixin.qq.com');
    return url.protocol === 'https:' && official && !url.username && !url.password && !url.port ? url.href : null;
  } catch { return null; }
}

function PairQr({value}) {
  const payload = wechatQr(value);
  const drawing = useMemo(() => {
    if (!payload) return null;
    try {
      const qr = qrcode(0, 'M');
      qr.addData(payload, 'Byte'); qr.make();
      const modules = qr.getModuleCount(), path = [];
      for (let row = 0; row < modules; row++) for (let column = 0; column < modules; column++) {
        if (qr.isDark(row, column)) path.push(`M${column + 4} ${row + 4}h1v1h-1z`);
      }
      return {size: modules + 8, path: path.join('')};
    } catch { return null; }
  }, [payload]);
  if (!drawing) return <p role="status">暂时无法生成二维码，请取消后重新连接。</p>;
  return <svg className="channel-qr" width="232" height="232" viewBox={`0 0 ${drawing.size} ${drawing.size}`}
    role="img" aria-label="微信连接二维码，请用微信扫一扫" shapeRendering="crispEdges">
    <path fill="#fff" d={`M0 0h${drawing.size}v${drawing.size}H0z`}/>
    <path fill="#000" d={drawing.path}/>
  </svg>;
}

export function ChannelsPage({refreshKey = 0} = {}) {
  const [channels, setChannels] = useState(null), [connections, setConnections] = useState(null);
  const [error, setError] = useState(null), [warning, setWarning] = useState(null);
  const [testing, setTesting] = useState(null), [probes, setProbes] = useState({});
  const [editing, setEditing] = useState(null), [saving, setSaving] = useState(false), [saveError, setSaveError] = useState(null);
  const [enrollBusy, setEnrollBusy] = useState(null), [enrollError, setEnrollError] = useState(null);
  const [enrollToken, setEnrollToken] = useState(''), [disconnect, setDisconnect] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const active = useRef(true), operation = useRef(null);

  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    let live = true, timer;
    async function load() {
      if (operation.current) return;
      try {
        const data = await api('/channels');
        if (!live || operation.current) return;
        setError(null);
        setChannels(data.channels ?? []);
        const hasEnrollment = Boolean(data.telegram || data.wechat);
        setConnections(hasEnrollment ? data : null);
        if (hasEnrollment && (pending(data.telegram?.status) || pending(data.wechat?.status))) timer = setTimeout(load, 1500);
      } catch (e) { if (live && !operation.current) setError(e); }
    }
    void load();
    return () => { live = false; clearTimeout(timer); };
  }, [refreshKey, refresh]);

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

  async function enrollAct(id, action, body = {}) {
    if (operation.current) return;
    operation.current = id;
    setEnrollBusy(id); setEnrollError(null);
    setRefresh(value => value + 1);
    if (action === 'disconnect') {
      setConnections(state => state ? {...state, [id]: null} : state);
      setDisconnect(null);
    }
    try { await api('/channels/' + id + '/' + action, body, {timeoutMs: 18000}); }
    catch (e) {
      if (active.current) setEnrollError({id, text: ['operation_unconfirmed', 'connection_lost'].includes(e.code) ?
        '未能确认操作结果。请刷新连接状态，再决定是否重试。' : '未能完成操作。请检查输入或连接状态后重试。'});
    } finally {
      operation.current = null;
      if (active.current) { setEnrollBusy(null); setRefresh(value => value + 1); }
    }
  }

  const enrollEntry = id => enrollBusy === id ? null : connections?.[id];
  const tgConn = enrollEntry('telegram'), wxConn = enrollEntry('wechat');
  const tgCode = telegramCode(tgConn?.pairCode), tgLink = telegramStartUrl(tgConn?.startUrl, tgCode);
  const enrollActions = (id, service) => {
    if (!service || (!pending(service.status) && !['connected', 'error'].includes(service.status))) return null;
    if (pending(service.status)) return <button type="button" disabled={Boolean(enrollBusy)} onClick={() => void enrollAct(id, 'disconnect')}>取消连接</button>;
    return disconnect === id ? <div className="channel-disconnect">
      <p>断开后这个渠道不再接收或发送新消息。不会删除聊天、会话或工作台交付记录。</p>
      <div className="row"><button type="button" disabled={Boolean(enrollBusy)} onClick={() => void enrollAct(id, 'disconnect')}>确认断开</button>
        <button type="button" onClick={() => setDisconnect(null)}>保持连接</button></div>
    </div> : <button type="button" disabled={Boolean(enrollBusy)} onClick={() => setDisconnect(id)}>{service.status === 'error' ? '重置连接' : '断开连接'}</button>;
  };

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
    {connections && <section className="section" aria-label="本人私聊快速配对">
      <div className="row between">
        <h2 className="section-heading">本机快速配对（本人私聊）</h2>
        <button type="button" disabled={Boolean(enrollBusy)} onClick={() => setRefresh(v => v + 1)}>刷新配对状态</button>
      </div>
      {enrollError && <p className="channel-alert" role="alert">{enrollError.id === 'telegram' ? 'Telegram' : '微信'}：{enrollError.text}</p>}
      <div className="channel-enroll-grid">
        <div className="channel-enroll-card">
          <div className="channel-card-head">
            <div className="channel-stamp channel-telegram" aria-hidden="true">T</div>
            <div><h3>Telegram 配对</h3><small>本人私聊 · Bot</small></div>
            <span className="channel-status" data-state={tgConn?.status ?? 'unknown'} role="status">{states[tgConn?.status] ?? '状态未知'}</span>
          </div>
          {tgConn?.status === 'error' && tgConn.message && <p className="channel-alert" role="alert">{tgConn.message.slice(0, 260)}</p>}
          {tgConn?.status === 'connected' && tgConn.label && <p className="subtle">连接账号：{tgConn.label.slice(0, 100)}</p>}
          {['disconnected', 'error'].includes(tgConn?.status) && <form onSubmit={e => {
            e.preventDefault(); const secret = enrollToken.trim(); if (!secret || operation.current) return;
            setEnrollToken(''); void enrollAct('telegram', 'start', {token: secret});
          }}>
            <label htmlFor="telegram-bot-token">BotFather 颁发的 Bot Token</label>
            <input id="telegram-bot-token" type="password" value={enrollToken} onChange={e => setEnrollToken(e.target.value)}
              autoComplete="off" spellCheck={false} maxLength={300} required disabled={Boolean(enrollBusy)}/>
            <button type="submit" className="primary" disabled={Boolean(enrollBusy) || !enrollToken.trim()}>开始配对</button>
          </form>}
          {tgConn?.status === 'waiting_for_owner' && <div className="channel-step">
            <p>打开 Bot 并发送配对指令：{tgCode ? <code>/start {tgCode}</code> : '请刷新查看'}</p>
            {tgLink && <a className="button primary" href={tgLink} target="_blank" rel="noopener noreferrer">打开 Telegram Bot</a>}
          </div>}
          {tgConn?.status === 'connecting' && <p role="status">正在验证 Bot，请稍等。</p>}
          {enrollActions('telegram', tgConn)}
        </div>
        <div className="channel-enroll-card">
          <div className="channel-card-head">
            <div className="channel-stamp channel-wechat" aria-hidden="true">微</div>
            <div><h3>个人微信扫码</h3><small>本人私聊 · 扫码连接</small></div>
            <span className="channel-status" data-state={wxConn?.status ?? 'unknown'} role="status">{states[wxConn?.status] ?? '状态未知'}</span>
          </div>
          {wxConn?.status === 'error' && wxConn.message && <p className="channel-alert" role="alert">{wxConn.message.slice(0, 260)}</p>}
          {wxConn?.status === 'connected' && wxConn.label && <p className="subtle">连接账号：{wxConn.label.slice(0, 100)}</p>}
          {['disconnected', 'error'].includes(wxConn?.status) && <button type="button" className="primary" disabled={Boolean(enrollBusy)} onClick={() => void enrollAct('wechat', 'start')}>生成连接二维码</button>}
          {wxConn?.status === 'waiting_for_scan' && <div className="channel-step">
            <PairQr value={wxConn.qrContent}/>
            <p className="subtle">用手机微信扫一扫并确认，不要分享二维码。</p>
          </div>}
          {wxConn?.status === 'waiting_for_owner' && <div className="channel-step">
            {telegramCode(wxConn.pairCode) ? <p>在刚连接的私聊发送配对码：<code>{wxConn.pairCode}</code></p> : <p>正在等待本人确认，请按手机提示操作。</p>}
          </div>}
          {wxConn?.status === 'connecting' && <p role="status">正在准备微信连接，请稍等。</p>}
          {enrollActions('wechat', wxConn)}
        </div>
      </div>
    </section>}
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
      <p>将 Telegram 的 <code>ownerChatId</code> 替换为你的私聊 ID，重启 Darwin 后测试连通；也可以直接通过上方「本机快速配对」连接本人私聊或个人微信。</p>
      <p>QQ 尚未实现，请保持关闭，预留 <code>QQ_BOT_APP_ID</code> 和 <code>QQ_BOT_CLIENT_SECRET</code>；个人微信可通过本机快速配对扫码连接。</p>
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
