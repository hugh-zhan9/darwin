import React, {useEffect, useMemo, useRef, useState} from 'react';
import qrcode from './vendor/qrcode.mjs';
import {api, peekCache} from './api.mjs';
import {Dialog} from './components.jsx';

const states = {
  connected: '已连接', disabled: '未连接', not_started: '未连接',
  connecting: '连接中', reconnecting: '重新连接中', closed: '已关闭', stopped: '已停止',
  not_registered: '未连接', probe_failed: '探测失败', unknown: '未知',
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

function ChannelDetails({channel}) {
  return <>
    <dl className="channel-meta">
      <div><dt>通信协议</dt><dd>{channel.protocol}</dd></div>
      <div><dt>账号 ID</dt><dd><code>{channel.accountId ?? '未配置'}</code></dd></div>
      <div><dt>Owner</dt><dd>{channel.ownerConfigured ? '已配置' : '未配置'}</dd></div>
    </dl>
    <div className="chips" aria-label="渠道能力">{Object.entries(capabilities).map(([id, label]) =>
      <span className={'cap-chip' + (channel.capabilities?.[id] ? ' enabled' : '')} key={id} title={channel.capabilities?.[id] ? '支持' : '不支持'}>{label}</span>)}</div>
    <div className="channel-env subtle">环境变量 · {channel.requiredEnv?.length ? channel.requiredEnv.map(name => <code key={name}>{name}</code>) : '无需额外配置'}</div>
  </>;
}

function statusClass(status) {
  if (status === 'connected') return 'status success';
  if (pending(status) || ['reconnecting', 'error'].includes(status)) return 'status attention';
  return 'status neutral';
}

function extractChannelsView(data) {
  if (!data) return {channels: null, connections: null};
  return {
    channels: (data.channels ?? []).filter(channel => channel.status !== 'planned'),
    connections: Boolean(data.telegram || data.wechat) ? data : null
  };
}

export function ChannelsPage({refreshKey = 0} = {}) {
  const initialView = extractChannelsView(peekCache('/channels'));
  const [channels, setChannels] = useState(() => initialView.channels), [connections, setConnections] = useState(() => initialView.connections);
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
        const view = extractChannelsView(data);
        setChannels(view.channels);
        setConnections(view.connections);
        if (view.connections && (pending(data.telegram?.status) || pending(data.wechat?.status))) timer = setTimeout(load, 1500);
      } catch (e) { if (live && !operation.current && (refresh > 0 || !peekCache('/channels'))) setError(e); }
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
      setChannels((result.channels ?? []).filter(channel => channel.status !== 'planned'));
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
      <p>断开后这个渠道不再接收或发送新消息，不会删除聊天、会话或工作台交付记录。</p>
      <div className="row"><button type="button" disabled={Boolean(enrollBusy)} onClick={() => void enrollAct(id, 'disconnect')}>确认断开</button>
        <button type="button" onClick={() => setDisconnect(null)}>保持连接</button></div>
    </div> : <button type="button" disabled={Boolean(enrollBusy)} onClick={() => setDisconnect(id)}>{service.status === 'error' ? '重置连接' : '断开连接'}</button>;
  };

  const feishu = channels?.find(item => item.id === 'feishu');
  const telegram = channels?.find(item => item.id === 'telegram');
  const tgStatus = (tgConn && tgConn.status !== 'disconnected') ? tgConn.status : (telegram?.status === 'connected' ? 'connected' : (tgConn?.status ?? telegram?.status ?? 'disconnected'));
  const wxStatus = wxConn?.status ?? 'disconnected';

  return <>
    <header className="page-head">
      <div><h1>消息渠道</h1><p>连接飞书、Telegram 或个人微信，在手机上直接给本机 Agent 发任务。</p></div>
      <button type="button" disabled={Boolean(enrollBusy)} onClick={() => setRefresh(v => v + 1)}>刷新状态</button>
    </header>
    {error && <p className="alert" role="alert">{error.message}</p>}
    {warning && <p className="alert" role="alert">{warning}</p>}
    {enrollError && <p className="channel-alert" role="alert">{enrollError.id === 'telegram' ? 'Telegram' : '个人微信'}：{enrollError.text}</p>}
    {!channels && !error && <p role="status" className="subtle">正在读取渠道状态…</p>}
    {channels && <section className="channel-grid" aria-label="渠道列表">
      {feishu && <article className="channel-card" key="feishu">
        <header className="row between">
          <div className="row"><span className="channel-mark feishu" aria-hidden="true">飞</span><h2>飞书</h2></div>
          <span className={statusClass(feishu.status)}>{feishu.status === 'connected' ? '已连接' : feishu.status === 'reconnecting' ? '重新连接中' : '未连接'}</span>
        </header>
        <p>{feishu.note}</p>
        {feishu.enabled && feishu.implemented && <div className="row">
          <button type="button" disabled={testing !== null} onClick={() => testChannel('feishu')}>{testing === 'feishu' ? '正在测试…' : '测试连接'}</button>
        </div>}
        {probes.feishu && <p role={probes.feishu.ok ? 'status' : 'alert'} className={probes.feishu.ok ? 'subtle' : 'alert'}>
          {probes.feishu.error ?? (probes.feishu.ok ? '连接正常 · ' : '连接异常 · ') + (states[probes.feishu.status] ?? probes.feishu.status)}
        </p>}
        <details className="subtle-details"><summary>技术详情</summary><ChannelDetails channel={feishu}/></details>
      </article>}

      {(telegram || tgConn) && <article className="channel-card" key="telegram">
        <header className="row between">
          <div className="row"><span className="channel-mark telegram" aria-hidden="true">T</span><h2>Telegram</h2></div>
          <span className={statusClass(tgStatus)} role="status">{states[tgStatus] ?? '未连接'}</span>
        </header>
        <p>{telegram?.note ?? '通过 Telegram Bot 私聊本机 Agent，接收交付通知与下发指令。'}</p>
        {tgConn?.status === 'error' && tgConn.message && <p className="channel-alert" role="alert">{tgConn.message.slice(0, 260)}</p>}
        {tgStatus === 'connected' && <>
          {(tgConn?.label || probes.telegram?.bot?.username) && <p className="subtle">机器人：{tgConn?.label?.slice(0, 100) ?? `@${probes.telegram.bot.username}`}</p>}
          <div className="row">
            {telegram?.enabled && telegram?.implemented && <button type="button" disabled={testing !== null} onClick={() => testChannel('telegram')}>{testing === 'telegram' ? '正在测试…' : '测试连接'}</button>}
            {enrollActions('telegram', tgConn)}
          </div>
          {probes.telegram && <p role={probes.telegram.ok ? 'status' : 'alert'} className={probes.telegram.ok ? 'subtle' : 'alert'}>
            {probes.telegram.error ?? (probes.telegram.ok ? '连接正常 · ' : '连接异常 · ') + (states[probes.telegram.status] ?? probes.telegram.status)}
            {probes.telegram.bot?.username && <> · @{probes.telegram.bot.username}</>}
          </p>}
        </>}
        {tgStatus === 'waiting_for_owner' && <>
          <div className="channel-step">
            <p>打开 Bot 并发送配对指令：{tgCode ? <code>/start {tgCode}</code> : '请刷新查看'}</p>
            {tgLink && <a className="button primary" href={tgLink} target="_blank" rel="noopener noreferrer">打开 Telegram Bot</a>}
          </div>
          {enrollActions('telegram', tgConn)}
        </>}
        {tgStatus === 'connecting' && <>
          <p role="status">正在验证 Bot，请稍等。</p>
          {enrollActions('telegram', tgConn)}
        </>}
        {!['connected', 'waiting_for_owner', 'connecting'].includes(tgStatus) && <form onSubmit={e => {
          e.preventDefault();
          const secret = enrollToken.trim();
          if (!secret || operation.current) return;
          setEnrollToken('');
          void enrollAct('telegram', 'start', {token: secret});
        }}>
          <label htmlFor="telegram-bot-token">Bot Token（来自 @BotFather）</label>
          <input id="telegram-bot-token" type="password" value={enrollToken} onChange={e => setEnrollToken(e.target.value)}
            placeholder="粘贴 BotFather 颁发的 Bot Token" autoComplete="off" spellCheck={false} maxLength={300} required disabled={Boolean(enrollBusy)}/>
          <div className="row" style={{marginTop: 10}}>
            <button type="submit" className="primary" disabled={Boolean(enrollBusy) || !enrollToken.trim()}>开始配对</button>
            {tgConn?.status === 'error' && enrollActions('telegram', tgConn)}
          </div>
        </form>}
        <details className="subtle-details"><summary>高级配置</summary>
          {telegram && <>
            <div className="row" style={{marginTop: 10}}>
              <button type="button" disabled={testing === 'telegram'} onClick={() => { setSaveError(null); setEditing(telegram); }}>手动配置</button>
              {telegram.enabled && telegram.implemented && tgStatus !== 'connected' && <button type="button" disabled={testing !== null} onClick={() => testChannel('telegram')}>{testing === 'telegram' ? '正在测试…' : '测试连接'}</button>}
            </div>
            {tgStatus !== 'connected' && probes.telegram && <p role={probes.telegram.ok ? 'status' : 'alert'} className={probes.telegram.ok ? 'subtle' : 'alert'}>
              {probes.telegram.error ?? (probes.telegram.ok ? '连接正常 · ' : '连接异常 · ') + (states[probes.telegram.status] ?? probes.telegram.status)}
              {probes.telegram.bot?.username && <> · @{probes.telegram.bot.username}</>}
            </p>}
            <ChannelDetails channel={telegram}/>
          </>}
        </details>
      </article>}

      <article className="channel-card" key="wechat">
        <header className="row between">
          <div className="row"><span className="channel-mark channel-wechat" aria-hidden="true">微</span><h2>个人微信</h2></div>
          <span className={statusClass(wxStatus)} role="status">{states[wxStatus] ?? '未连接'}</span>
        </header>
        <p>扫码绑定个人微信，在微信私聊里直接给本机 Agent 发消息。</p>
        {wxConn?.status === 'error' && wxConn.message && <p className="channel-alert" role="alert">{wxConn.message.slice(0, 260)}</p>}
        {wxStatus === 'connected' && <>
          {wxConn?.label && <p className="subtle">已绑定账号：{wxConn.label.slice(0, 100)}</p>}
          {enrollActions('wechat', wxConn)}
        </>}
        {wxStatus === 'waiting_for_scan' && <>
          <div className="channel-step">
            <PairQr value={wxConn.qrContent}/>
            <p className="subtle">用手机微信扫一扫并确认，不要分享二维码。</p>
          </div>
          {enrollActions('wechat', wxConn)}
        </>}
        {wxStatus === 'waiting_for_owner' && <>
          <div className="channel-step">
            {telegramCode(wxConn.pairCode) ? <p>在刚连接的微信私聊发送一次性配对码：<code>{wxConn.pairCode}</code></p> : <p>正在等待本人确认，请按手机提示操作。</p>}
          </div>
          {enrollActions('wechat', wxConn)}
        </>}
        {wxStatus === 'connecting' && <>
          <p role="status">正在准备微信连接，请稍等。</p>
          {enrollActions('wechat', wxConn)}
        </>}
        {['disconnected', 'error'].includes(wxStatus) && <div className="row">
          <button type="button" className="primary" disabled={Boolean(enrollBusy)} onClick={() => void enrollAct('wechat', 'start')}>生成扫码二维码</button>
          {wxConn?.status === 'error' && enrollActions('wechat', wxConn)}
        </div>}
      </article>
    </section>}

    <details className="panel channel-config">
      <summary>配置示例 · config.json 与 .env</summary>
      <p>在 <code>config.json</code> 设置非敏感选项。Bot 凭据仅存于本机 <code>.env</code>，不要提交到仓库。</p>
      <pre>{`{
  "channels": {
    "telegram": { "enabled": true, "accountId": "default", "ownerChatId": "123456789" },
    "wechat": { "enabled": false }
  }
}`}</pre>
      <pre>TELEGRAM_BOT_TOKEN=你的机器人令牌</pre>
      <p>将 Telegram 的 <code>ownerChatId</code> 替换为你的私聊 ID，重启 Darwin 后测试连接；也可以直接在上方渠道卡片中完成快速配对。</p>
    </details>
    {editing && <Dialog title="配置 Telegram 渠道" close={() => setEditing(null)} busy={saving}>
      {saveError && <p className="alert" role="alert">{saveError.message}</p>}
      <form className="dialog-form" onSubmit={saveConfig}>
        <label className="check"><input type="checkbox" name="enabled" defaultChecked={editing.enabled}/>启用 Telegram 渠道</label>
        <div className="form-grid">
          <label>账号 ID<input name="accountId" required defaultValue={editing.accountId ?? 'default'}/></label>
          <label>Owner 私聊 ID<input name="ownerChatId" placeholder="填写你的 Telegram Chat ID" defaultValue={editing.ownerChatId}/></label>
        </div>
        <label>允许的群 ID（逗号分隔，可选）<input name="allowedGroupIds" defaultValue={editing.allowedGroupIds?.join(', ')}/></label>
        <label>Bot Token<input name="botToken" type="password" autoComplete="new-password"
          placeholder={editing.tokenConfigured ? '已配置，留空保持不变' : '填入 TELEGRAM_BOT_TOKEN，将写入本机 .env'}/></label>
        <details><summary>高级设置</summary><label>API Base（可选）<input name="apiBase" type="url" defaultValue={editing.apiBase}/></label></details>
        <footer><button className="primary">保存配置</button></footer>
      </form>
    </Dialog>}
  </>;
}
