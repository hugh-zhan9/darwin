import {workbenchDecision} from '../packages/god-feishu/workbench-decisions.mjs';
import { workbenchCard, openDesktop } from '../packages/god-feishu/workbench.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { SelectedHistory } from './history.mjs';
import { ContinuityManagement } from './continuity-management.mjs';
import { Sessions } from './sessions.mjs';
import { backendOf } from './agents/identity.mjs';
import { supportsGroupDefault } from './agents/registry.mjs';
import { chatOf, keyOf, sameTarget, isPrivateTarget, sameChat, sameAccount } from './target.mjs';
import { sessionStatus } from './presentation.mjs';
import { extractFiles } from './artifacts.mjs';
import { managementCard, actionButton, buttonRow, cardForm, cardInput, cardSelect, cardMarkdown as md, escapeCardText as esc } from './feishu/cards.mjs';

const PAGE = 5, TTL = 30 * 60 * 1000;
const time = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '未知';
const runStates = { starting: '准备中', queued: '排队', running: '执行中', waiting: '待回答', unknown: '结果未确认', completed: '已完成', interrupted: '已停止', failed: '失败', cancelled: '已取消' };

export class Management {
  constructor({ gateway, now = Date.now }) {
    this.g = gateway; this.now = now; this.actions = new Map(); this.operations = new Set();
    this.sessions = new Sessions(gateway); this.history = new SelectedHistory(gateway,this.sessions);
    this.continuityManagement = new ContinuityManagement(this);
  }
  scope(target, context) {
    target = this.g.store.target(target, context.chatType === 'group' ? 'group' : undefined);
    if (!this.g.isOwner(context.senderId, target)) throw new Error('管理界面仅配置的本人可操作。');
    const chatId = chatOf(target);
    const type = isPrivateTarget(target) ? 'private' : 'group';
    if (context.chatType && (context.chatType === 'p2p') !== (type === 'private')) throw new Error('入口会话类型不一致。');
    if (type === 'group' && !this.g.store.group(target)) throw new Error('请先在本群 /bind 项目名。');
    if (!context.chatType) throw new Error('无法确认管理入口。');
    return { type, chatId, target };
  }
  validScope(scope) {
    if (this.g.stopped) return false;
    if (scope.type === 'private') return true;
    const bound = !!this.g.store.group(scope.target ?? scope.chatId);
    return scope.allowUnboundGroup ? !bound : bound;
  }
  prune() {
    for (const [token, row] of this.actions) if (row.expiresAt <= this.now()) this.actions.delete(token);
    while (this.actions.size > 2000) this.actions.delete(this.actions.keys().next().value);
  }
  async send(scope, title, build, valid = () => true, { view, messageId } = {}) {
    scope = { ...scope, target: this.g.store.target(scope.target ?? scope.chatId,scope.type) };
    if (!this.validScope(scope) || !valid()) throw new Error('管理范围已变化，请重新打开。');
    this.prune();
    const pending = [];
    const button = (label, operation, data = {}, options = {}) => {
      const token = randomBytes(16).toString('hex');
      pending.push([token, { operation, data, scope, view, expiresAt: this.now() + TTL }]);
      return actionButton(label, token, options);
    };
    const card = managementCard(title, build(button));
    if (['dashboard', 'collaboration', 'collaborationList'].includes(view)) card.config.update_multi = true;
    if (['collaboration', 'collaborationList'].includes(view) && messageId) for (const [key, row] of this.actions) if (row.messageId === messageId && sameChat(row.receiptTarget,scope.target)) this.actions.delete(key);
    const allowed = () => this.validScope(scope) && valid();
    const result = messageId
      ? await this.g.messenger.updateCard(scope.target, messageId, card, allowed)
      : await this.g.messenger.card(scope.target, card, allowed);
    if (!result?.messageId) throw new Error('未确认管理卡片消息 ID，请重新打开。');
    if (messageId && result.messageId !== messageId) throw new Error('卡片更新结果未确认，请重新发送 /dashboard。');
    if (!valid() || !this.validScope(scope)) return result;
    const deliveryTarget = scope.target;
    const receiptTarget = result.receiptTarget;
    if (!receiptTarget || receiptTarget.channel !== deliveryTarget.channel || receiptTarget.accountId !== deliveryTarget.accountId || receiptTarget.scope !== deliveryTarget.scope) throw new Error('管理卡片的实际会话回执未确认；未激活动作，不会重发。');
    const executionScope = { ...scope, chatId: chatOf(receiptTarget), target: receiptTarget };
    for (const [token, row] of pending) this.actions.set(token, { ...row, scope: executionScope, deliveryTarget, receiptTarget, messageId: result.messageId });
    this.prune(); this.g.touchReadTopic(scope.target);
    return result;
  }
  receive(event) {
    if (!this.g.isOwner(event?.origin?.actorId, event?.origin) || this.g.stopped) return;
    const token = event.action?.value?.token;
    if (typeof token !== 'string') return;
    this.prune();
    const row = this.actions.get(token);
    if (!row || row.receiptTarget.chatId !== event.origin?.chatId || row.messageId !== event.origin?.messageId ||
        row.receiptTarget.channel !== (event.origin.channel) || row.receiptTarget.accountId !== (event.origin.accountId) ||
        (event.origin?.scope && event.origin.scope !== row.receiptTarget.scope) || (event.origin?.topicId && event.origin.topicId !== row.receiptTarget.topicId)) return;
    if (row.view==='workflow_decision' || row.view === 'collaborationList' && row.operation === 'collabList' || row.view === 'collaboration' && row.operation !== 'collabText' || row.view === 'dashboard' && ['dashboard', 'dashboardFilter'].includes(row.operation)) {
      // Invalidate this rendered page before IO; stale siblings cannot overwrite its replacement.
      for (const [key, action] of this.actions) if (action.messageId === row.messageId && sameTarget(action.receiptTarget,row.receiptTarget)) this.actions.delete(key);
    } else this.actions.delete(token);
    // A switch drains agent output; it must not await its own control operation.
    const work = this.g.enqueue(row.scope.target, () => this.handle(row, event.form ?? {}), undefined, true, false);
    this.operations.add(work);
    void work.finally(() => this.operations.delete(work)).catch(() => {});
    return work;
  }
  async command(target, text, context) {
    const scope = this.scope(target, context);
    if (/^\/workbench(?:\s|$)/.test(text)){const parts=text.trim().split(/\s+/);if(parts.length>2)throw Error('用法：/workbench [交付ID]');return workbenchCard(this,scope,parts[1]);}
    if (text === '/center') return this.center(scope);
    if (text === '/dashboard') return this.dashboard(scope);
    if (text === '/handoff') {
      const id = this.g.store.binding(target);
      if (!id) throw new Error('请先在原会话 /new 或 /resume，再发起交接。');
      return this.g.handoffs.setup(scope, id);
    }
    throw new Error('用法：/center、/dashboard 或 /handoff。');
  }
  async center(scope, filters, page = 0, snapshot) {
    const result = snapshot ?? await this.sessions.list(scope, filters);
    const pages = Math.max(1, Math.ceil(result.rows.length / PAGE)); page = Math.min(Math.max(0, page), pages - 1);
    const selected = result.rows.slice(page * PAGE, (page + 1) * PAGE), f = result.filters;
    return this.send(scope, '会话中心', button => {
      const elements = [md(`${scope.type === 'private' ? '本人私聊 · 全局' : `本群 · ${esc(f.project)}`} · ${result.rows.length} 个会话 · 第 ${page + 1}/${pages} 页`)];
      elements.push(cardForm('session_filter', [
        ...(scope.type === 'private' ? [cardSelect('project', '项目', [['all', '全部项目'], ...Object.keys(this.g.config.projects).map(key => [key, key])], f.project)] : []),
        cardSelect('agent', 'Agent', [['all', '全部 Agent'], ...[...this.g.agents].map(([id, a]) => [id, a.label])], f.agent),
        cardInput('query', '搜索名称、标题和最近回复摘要', f.query, { max: 200 }),
        cardSelect('favorite', '收藏', [['all', '全部'], ['yes', '仅收藏']], f.favorite),
        cardSelect('archive', '归档', [['active', '未归档'], ['archived', '已归档'], ['all', '全部']], f.archive),
        button('筛选', 'centerFilter', { filters: f }, { name: 'session_filter_submit', submit: true, primary: true }),
      ]));
      if (!selected.length) elements.push(md(result.errors.length ? '已查询部分没有匹配会话；仍有来源未完整查询。' : '没有匹配的会话。'));
      for (const row of selected) elements.push(md(`**${esc(row.title.slice(0, 120))}**${row.meta.favorite ? ' ★' : ''}${row.meta.archived ? ' · 已归档' : ''}\n${esc(row.project)} · ${esc(row.backend)} · ${sessionStatus(row.status)}\n最近活动：${time(row.updatedAt)}\n${row.summaryUnknown ? '最近回复暂不可查询' : esc(row.preview?.slice(0, 180) ?? '')}`),
        button('查看与管理', 'session', { id: row.id }));
      if (result.errors.length) elements.push(md(`未完整查询：\n${result.errors.slice(0, 8).map(esc).join('\n')}${result.errors.length > 8 ? '\n其余来源也存在查询失败，请缩小筛选范围。' : ''}`));
      const navigation = [];
      if (page) navigation.push(button('上一页', 'center', { filters: f, page: page - 1, snapshot: result }));
      if (page + 1 < pages) navigation.push(button('下一页', 'center', { filters: f, page: page + 1, snapshot: result }));
      if (navigation.length) elements.push(buttonRow(...navigation));
      if(scope.type==='private')elements.push(buttonRow(button('Agent 安装与历史','discoveryView'),button('上下文续接管理','continuityList',{filter:{}})));
      elements.push(buttonRow(button('新建会话', 'newForm'), button('任务面板', 'dashboard'), button('交接记录', 'handoffs'), button('协作任务', 'collabList'), button('刷新', 'center', { filters: f, page })));
      return elements;
    }, () => selected.every(row => this.sessions.allowed(scope, row.id)));
  }
  async session(scope, id) {
    const row = await this.sessions.get(scope, id), meta = row.meta;
    return this.send(scope, '会话管理', button => [
      md(`**${esc(row.title.slice(0, 120))}**\n${esc(row.project)} · ${esc(row.backend)} · ${sessionStatus(row.status)}\n${esc(this.sessions.location(row))}\n会话 ID：${esc(id)}\n最近活动：${time(row.updatedAt)}\n${esc(row.preview?.slice(0, 600) ?? '')}`),
      button('继续此会话', 'resume', { id, bindingRevision: meta.binding_revision }),
      button('查看状态', 'status', { id }),
      button('上下文与分段', 'continuityList', {filter:{sessionId:id}}),
      cardForm('rename_session', [cardInput('title', '自定义名称（留空恢复原名）', meta.title, { max: 120 }), button('保存名称', 'organize', { id, revision: meta.revision, field: 'title' }, { name: 'rename_submit', submit: true })]),
      button(meta.favorite ? '取消收藏' : '收藏', 'organize', { id, revision: meta.revision, patch: { favorite: !meta.favorite } }),
      button(meta.archived ? '取消归档' : '归档', 'organize', { id, revision: meta.revision, patch: { archived: !meta.archived } }),
      button('交给另一 Agent', 'handoffSetup', { id }), button('交接关联', 'handoffList', { sessionId: id }), button('返回会话中心', 'center'),
    ], () => this.sessions.allowed(scope, id));
  }
  async discoveryView(scope,refresh=false) {
    const view=await this.continuityManagement.discovery(scope,refresh);
    return this.send(scope,'Agent 安装与历史',button=>[
      md('安装、连通、认证与历史能力分别核实；刷新不安装、不登录、不调用模型。'),
      ...view.instances.map(row=>md(`${esc(row.backend)} · ${esc(row.kind)} · ${row.selected?'当前实例':'候选'} · 版本 ${esc(row.version??'未知')}\n安装 ${esc(row.installed)} · 连通 ${esc(row.connection)} · 认证 ${esc(row.authentication)}\n${Object.entries(row.capabilities).map(([k,v])=>`${esc(k)}: ${esc(v.status)} (${esc(v.reason??'未核实')})`).join('\n')}`)),
      ...(view.instances.length&&Object.keys(this.g.config.projects).length?[cardForm('history_select',[
        cardSelect('projectId','项目',Object.keys(this.g.config.projects).map(k=>[k,k]),Object.keys(this.g.config.projects)[0]),
        cardSelect('instanceId','实例',view.instances.map(r=>[r.id,`${r.backend} · ${r.kind} · ${r.id.slice(0,8)}`]),view.instances[0].id),
        button('只读历史目录','historyDiscover',{}, {name:'history_select_submit',submit:true}),
      ])]:[md('尚无已发现实例；请显式刷新。')]),button('刷新安装发现','discoveryRefresh'),button('返回会话中心','center'),
    ]);
  }
  async historyDiscover(scope,input) {
    const view=await this.continuityManagement.discover(scope,input);
    return this.send(scope,'项目历史目录',button=>[
      md(`${esc(view.projectId)} · ${view.complete?'目录完整':'目录部分可用'}\n${view.issues.map(esc).join('\n')}\n未选择记录前不读正文。`),
      ...view.data.flatMap(row=>[md(`${esc(row.title)} · ${esc(row.source)} · ${time(row.updatedAt)}\n活动 ${esc(row.activity)} · 可恢复 ${row.resumable?'已核实':'未核实/不支持'} · ${esc(row.reason??'')}`),button('选中并读取正文','historyRead',{sessionRef:row.sessionRef,resumable:row.resumable})]),
      ...(!view.data.length?[md('没有可见历史。')]:[]),
      ...(view.nextCursor?[button('下一页目录','historyDiscover',{input:{...input,cursor:view.nextCursor}})]:[]),button('返回安装发现','discoveryView'),
    ]);
  }
  async historyRead(scope,data) {
    const page=await this.continuityManagement.read(scope,{sessionRef:data.sessionRef,...(data.expectedVersion?{expectedVersion:data.expectedVersion}:{}),...(data.cursor?{cursor:data.cursor}:{})}),range={start:page.coverage.start,end:page.coverage.end};
    return this.send(scope,'选中历史正文',button=>[
      md(`版本 ${esc(page.bodyVersion)} · ${esc(page.coverage.state)} · ${range.start}–${range.end}/${page.coverage.totalBytes} bytes · ${esc(page.coverage.reason??'')}\n卡片仅显示各条前500字；完整选中页请在本机工作台查看。读取不会自动分析。`),
      ...page.messages.slice(0,8).map(m=>md(`${esc(m.role)} / ${esc(m.type)} · ${esc(m.sourceRef)}\n${esc(m.text.slice(0,500))}`)),
      ...(page.messages.length>8?[md(`本页共 ${page.messages.length} 条，卡片仅显示前8条。`)]:[]),
      ...(range.end>range.start?[button('分析此页范围（调用模型）','historyAnalyze',{input:{sessionRef:data.sessionRef,bodyVersion:page.bodyVersion,range,requestKey:randomBytes(16).toString('hex')}})]:[]),
      ...(data.resumable?[button('恢复到本人当前私聊','historyResume',{input:{sessionRef:data.sessionRef,bodyVersion:page.bodyVersion,...this.history.entry(scope),requestKey:randomBytes(16).toString('hex')}})]:[md('未证明外部空闲与原权限，不提供恢复；不会创建替代会话。')]),
      ...(page.nextCursor?[button('下一页正文','historyRead',{...data,cursor:page.nextCursor,expectedVersion:page.bodyVersion})]:[]),button('返回安装发现','discoveryView'),
    ]);
  }
  async historyAnalysis(scope,runId) {
    const view=await this.continuityManagement.analysis(scope,runId);
    return this.send(scope,'所选历史分析',button=>[md(`运行 ${esc(view.runId)} · ${esc(view.state)}\n版本 ${esc(view.bodyVersion)} · 范围 ${esc(JSON.stringify(view.coverage))}\n${esc(view.error??'')}\n${view.result?esc(JSON.stringify(view.result).slice(0,6000)):'尚无已核实结果。'}\n卡片最多展示6000字，完整结构在本机工作台查询。`),button('查询原分析运行','historyAnalysis',{runId}),button('返回安装发现','discoveryView')]);
  }
  async continuityList(scope,filter={}) {
    const rows=await this.continuityManagement.entries(scope,filter),deliveries=scope.type==='private'&&!filter.deliveryId&&!filter.sessionId?this.g.workflow.list():[];
    return this.send(scope,'上下文续接管理',button=>[
      md('原生恢复继续同一段；上下文续接创建同 Agent / 同模型的新段，不代表任务完成。'),
      ...rows.flatMap(row=>[md(`${esc(row.owner.kind)} · ${esc(row.owner.project)} · ${esc(row.owner.backend)}\n${esc(row.reason??row.operation?.state??'未启用')}`),button('查看策略与分段','continuityDetail',{row})]),
      ...(!rows.length?[md('当前没有可管理会话。')]:[]),
      ...(deliveries.length?[cardForm('continuity_delivery',[cardSelect('deliveryId','交付或小黑屋',deliveries.map(d=>[d.id,d.title]),deliveries[0].id),button('查看原任务会话','continuityDelivery',{}, {name:'continuity_delivery_submit',submit:true})])]:[]),button('返回会话中心','center'),
    ]);
  }
  async continuityDetail(scope,row) {
    if(row.logicalId)row=await this.continuityManagement.describe(scope,row.logicalId);
    const labels={prepare:'准备续接',continue:'继续原续接',inspect:'核实原操作',cancel:'取消未发送续接'};
    return this.send(scope,'连续性详情',button=>[
      md(`${esc(row.owner.kind)} · ${esc(row.owner.project)} · ${esc(row.owner.backend)} · ${esc(row.owner.model??'模型未知')}\n逻辑会话 ${esc(row.logicalId??'历史未启用')}\n策略 ${esc(row.policy?.mode??'notify')} · 阈值 ${row.policy?.thresholdPercent??80}%\n当前窗口 ${row.contextHealth?.ratio==null?'未知':Math.round(row.contextHealth.ratio*100)+'%'} · 可信度 ${esc(row.contextHealth?.quality??'unknown')}\n操作 ${esc(row.operation?.state??'无')} · ${esc(row.operation?.reason??row.reason??'')}\n${(row.segments??[]).map(s=>`段 ${s.epoch}: ${esc(s.nativeSessionId)} · ${esc(s.state)}`).join('\n')}`),
      ...row.allowedActions.filter(a=>labels[a]).map(action=>button(labels[action],'continuityAction',{logicalId:row.logicalId,input:{action,expectedRevision:row.revision,requestKey:randomBytes(16).toString('hex')}})),
      ...(['enable','configure'].some(a=>row.allowedActions.includes(a))?[cardForm('continuity_policy',[
        cardSelect('mode','策略',[['auto','自动'],['notify','仅提示'],['off','关闭后续触发']],row.policy?.mode??'auto'),cardInput('thresholdPercent','阈值 50–95',String(row.policy?.thresholdPercent??80),{max:3}),
        button(row.logicalId?'保存策略':'显式启用此历史任务','continuityConfigure',{row,requestKey:randomBytes(16).toString('hex')},{name:'continuity_policy_submit',submit:true}),
      ])]:[]),button('返回续接管理','continuityList',{filter:{}}),
    ]);
  }
  async helpCard(scope, summaryText) {
    return this.send(scope, '私聊使用帮助', button => [
      md(summaryText),
      buttonRow(button('新建会话', 'startForm', {}, { primary: true }), button('切换 Agent', 'agentPicker'), button('会话中心', 'center')),
      buttonRow(button('任务面板', 'dashboard'), button('研发工作台', 'workflow_list'), button('查看全部命令', 'helpAll')),
    ]);
  }
  async agentPicker(scope) {
    const current = this.g.store.selected(scope.target);
    return this.send(scope, '切换 Agent', button => [
      md(`当前 Agent：${esc(current)}`),
      ...[...this.g.agents].filter(([, agent]) => agent.available).map(([id, agent]) =>
        button(`${agent.label}${id === current ? '（当前）' : ''}`, 'selectAgent', { backend: id }, { primary: id === current })),
    ]);
  }
  async bindProjectCard(chatId, context) {
    const target = this.g.store.target(chatId, 'group');
    if (!this.g.isOwner(context.senderId, target) || context.chatType !== 'group' || isPrivateTarget(target) || target.topicId || this.g.store.group(target)) throw new Error('仅配置的本人可在未绑定的群主消息流选择项目。');
    const scope = { type: 'group', chatId: chatOf(target), target, allowUnboundGroup: true };
    return this.send(scope, '绑定项目', button => [
      md('选择要绑定到本群的项目。'),
      ...Object.keys(this.g.config.projects).map(project => button(project, 'bindGroupProject', { project })),
    ]);
  }
  async newForm(scope) {
    return this.send(scope, '新建会话', button => [md(scope.type === 'group' ? `在本群新建独立可写话题 · 项目 ${esc(this.g.store.group(scope.target ?? scope.chatId))}` : '选择项目和 Agent，新建独立会话。原历史保留。'), cardForm('new_session', [
      ...(scope.type === 'private' ? [cardSelect('project', '项目', Object.keys(this.g.config.projects).map(key => [key, key]), Object.keys(this.g.config.projects)[0])] : []),
      cardSelect('agent', 'Agent', [...this.g.agents].filter(([id]) => scope.type === 'private' || supportsGroupDefault(id)).map(([id, a]) => [id, a.label]), scope.type === 'group' ? this.g.store.groupAgent(scope.target) : this.g.store.selected(scope.target)),
      button('创建', 'new', {}, { name: 'new_submit', submit: true, primary: true }),
    ])]);
  }
  pendingStart(scope, id, revision) {
    this.g.inputs.prune();
    const row = this.g.store.input(id);
    if (!row || (revision !== undefined && row.revision !== revision) || row.inputKind !== 'unbound' || row.phase !== 'received' || row.submissionPhase !== 'not_submitted' || row.startRequested || !row.payload || row.expiresAt <= this.now() || !this.g.isOwner(row.senderId, row.target) || !sameTarget(row.target, scope.target)) throw Object.assign(new Error('这条任务已处理、已过期或创建结果待核实，未重复执行。'), { submitted: false });
    return row;
  }
  async startForm(scope, inputId) {
    if (scope.type !== 'private') throw new Error('任务启动入口仅本人私聊可用。');
    const row = inputId ? this.pendingStart(scope, inputId) : null;
    const binding = this.g.store.binding(scope.target) ?? null, backend = this.g.store.selected(scope.target);
    return this.send(scope, row ? '选择项目，继续这条任务' : '开始新任务', button => [
      md(row ? `任务已保存，选好项目就开始，无需重发。\n${esc(row.payload.text.slice(0, 600))}\n附件 ${row.payload.files?.length ?? 0} · 图片 ${row.payload.imageKeys?.length ?? 0}` : '选一个项目即可开始，原会话历史保留。'),
      cardForm('start_task', [cardSelect('project', '在哪个项目处理？', Object.keys(this.g.config.projects).map(p => [p, p]), Object.keys(this.g.config.projects)[0]),
        button(row ? '开始处理' : '开始新任务', 'start_task', { inputId, revision: row?.revision, binding, backend }, { name: 'start_submit', submit: true, primary: true })]),
      md(this.g.evolution.summary()), ...(!row ? [button('更多设置', 'newForm')] : []), button('查看任务', 'dashboard'),
    ]);
  }
  async startTask(scope, data, form) {
    const g = this.g;
    const valid = () => (g.store.binding(scope.target) ?? null) === data.binding && g.store.selected(scope.target) === data.backend;
    if (scope.type !== 'private' || !valid()) throw Object.assign(new Error('当前任务入口已变化，请重新选择，未提交原任务。'), { submitted: false });
    g.project(form.project);
    const row = data.inputId ? this.pendingStart(scope, data.inputId, data.revision) : null;
    // Retire every sibling selection before any native creation can have effects.
    for (const [token, action] of this.actions) if (action.operation === 'start_task' && sameTarget(action.scope.target, scope.target) && action.data.inputId === data.inputId) this.actions.delete(token);
    await g.requireIdle(scope.target);
    const { thread } = await this.create(scope, form.project, data.backend, { valid, announce: !row,
      onCreating: () => { if (row) g.inputs.change(row.messageId, { startRequested: true }, ['received']); },
    });
    if (!row) return;
    if (g.store.binding(scope.target) !== thread.id) throw new Error('创建后的会话已变化，原任务未提交。');
    try {
      await g.submitInput(scope.target, row.payload.text, { messageId: row.messageId, senderId: row.senderId, chatType: 'p2p', imageKeys: row.payload.imageKeys, files: row.payload.files });
    } catch (error) { g.inputs.failed(row.messageId, error); throw error; }
  }
  blockerDetails(blocker) {
    const info = blocker?.inspection;
    if (!info) return null;
    const lines = [];
    if (blocker.runId) lines.push(`阻塞运行：${esc(blocker.runId)}${blocker.turnId ? ` · 轮次 ${esc(blocker.turnId)}` : ''}`);
    if (info.pendingTaskIds.length) lines.push(`未确认终态的后台任务：${esc(info.pendingTaskIds.join('、'))}`);
    if (info.pendingToolUseIds.length) lines.push(`未确认终态的工具调用：${esc(info.pendingToolUseIds.join('、'))}`);
    if (!info.pendingTaskIds.length && !info.pendingToolUseIds.length && !info.settledStatus) lines.push('缺少完整的旧版结束记录（settledStatus）。');
    const pg = info.processGroupId;
    if (info.processGroupState === 'absent') lines.push(`原进程组 ${pg} 已不存在（ESRCH），但不能仅凭进程组消失确认后台任务结果。`);
    else if (info.processGroupState === 'alive') lines.push(`原进程组 ${pg} 仍在运行，禁止解除阻塞。`);
    else if (info.processGroupState === 'eperm') lines.push(`原进程组 ${pg} 无权限探测（EPERM），禁止解除阻塞。`);
    else lines.push('原进程组身份缺失或状态未确认，禁止解除阻塞。');
    if (blocker.canOperatorRecover) {
      lines.push(`如已在本机核实上述任务确已结束，请由本机操作者执行：darwin recover --run ${esc(blocker.runId)} --reason "已核实原后台任务已结束"（保留原会话与历史，按中断记账，不重放旧输入）。`);
    }
    return lines.join('\n');
  }
  async recovery(scope, thread, error) {
    const g = this.g, id = thread.id, revision = g.store.sessionMetadata(id)?.binding_revision;
    const active = !!g.activeTurn(thread), canLeave = g.canLeaveSession(thread);
    const detail = error ?? thread.turns?.at(-1)?.error;
    const blockerText = !active && !canLeave ? this.blockerDetails(g.describeSessionBlocker?.(id)) : null;
    return this.send(scope, '任务状态与下一步', button => [
      md(detail ? g.agentError(detail, backendOf(id)) : active ? '任务仍在执行，可以等待结果或停止。' : canLeave ? '当前任务已结束，可以直接发下一条任务。' : '没有可停止的执行轮次，但后台状态尚未确认。请检查恢复，无需反复停止或新建。'),
      ...(blockerText ? [md(blockerText)] : []),
      button(active ? '停止任务' : '检查恢复', 'recover_session', { id, revision, turnId: g.activeTurn(thread)?.id, stop: active }),
      ...(canLeave && thread.status?.type === 'idle' && thread.turns?.at(-1)?.status === 'failed' ? [button('继续原任务', 'continue_task', { id, revision, turnId: thread.turns.at(-1).id }, { primary: true })] : []),
      ...(canLeave ? [button('开始新任务', 'startForm')] : []), button('查看详情', 'dashboard'),
    ], () => g.store.binding(scope.target) === id);
  }
  async recoverSession(scope, data) {
    const g = this.g;
    if (scope.type !== 'private' || g.store.binding(scope.target) !== data.id || g.store.sessionMetadata(data.id)?.binding_revision !== data.revision) throw Object.assign(new Error('原会话绑定已变化，未操作其他任务。'), { submitted: false });
    const thread = await g.controlSession(data.id);
    const turn = g.activeTurn(thread);
    if (data.stop && turn && turn.id === data.turnId) {
      await g.agentFor(data.id).interrupt(data.id, turn.id);
      return g.notice(scope.target, '已请求停止，等待后端确认；原任务和历史保留。');
    }
    return this.recovery(scope, thread);
  }
  async continueTask(scope, data) {
    const g = this.g;
    if (scope.type !== 'private' || g.store.binding(scope.target) !== data.id || g.store.sessionMetadata(data.id)?.binding_revision !== data.revision) throw Object.assign(new Error('原会话已变化，未提交继续请求。'), { submitted: false });
    const thread = await g.controlSession(data.id), last = thread.turns?.at(-1);
    if (!g.canLeaveSession(thread) || thread.status?.type !== 'idle' || last?.id !== data.turnId || last.status !== 'failed') throw Object.assign(new Error('原任务状态已变化，未重复提交继续请求。'), { submitted: false });
    // An explicit owner click starts a continuation in the existing context;
    // it never replays the failed turn's original tool calls or attachments.
    return g.submitInput(scope.target, '请继续上一轮未完成的任务。先核对已经完成的操作，避免重复执行；如果任务已经完成，只汇报结果。', { recovery: true, continuation: { sessionId: data.id, bindingRevision: data.revision, turnId: data.turnId } });
  }
  busy(id) { return id && this.g.store.runRecords().some(row => row.sessionId === id && !row.executionEnded && ['queued', 'starting', 'running', 'waiting', 'unknown'].includes(row.state)); }
  async create(scope, project, backend, { mode = 'write', onTarget = () => {}, onCreated = () => {}, onCreating = () => {}, announce = true, valid = () => true } = {}) {
    const g = this.g, agent = g.agents.get(backend);
    g.project(project);
    if (!agent?.available || (scope.type === 'group' && !supportsGroupDefault(backend)) || (mode === 'read' && !agent.capabilities.readOnly)) throw new Error('目标 Agent 不支持此入口或模式。');
    if (!valid()) throw new Error('来源已变化，未创建目标。');
    if (scope.type === 'private') {
      for (const id of [g.store.binding(scope.target), g.store.binding(scope.target, backend)]) if (this.busy(id)) throw new Error('当前或目标会话正在排队或执行。');
      // A read-only handoff must never temporarily select a parked writable session.
      if (mode === 'read' && g.store.mode(scope.target) === 'read' && g.store.selected(scope.target) !== backend) {
        const sourceId = g.store.binding(scope.target), destination = g.store.binding(scope.target, backend);
        const check = async () => {
          if (!valid() || g.store.binding(scope.target) !== sourceId || g.store.binding(scope.target, backend) !== destination || this.busy(sourceId) || this.busy(destination)) throw new Error('来源或目标绑定已变化，未切换。');
          await g.requireIdle(scope.target);
          if (destination) {
            let parked = await g.read(destination);
            if (backend === 'codex' && parked.status.type === 'notLoaded') parked = await agent.resume(destination);
            if (parked.status.type !== 'idle' || g.activeTurn(parked)) throw new Error('目标 Agent 原会话尚未空闲。');
          }
        };
        await check();
        const thread = await agent.create(g.project(project), 'read');
        onCreated(thread, scope.target);
        await Promise.all([...g.outputs].filter(([, route]) => route === keyOf(scope.target)).map(([work]) => work));
        await check();
        if (!valid()) throw new Error('来源已变化，未切换。');
        g.store.atomic(() => {
          g.store.select(scope.target, backend); g.store.bind(scope.target, thread.id);
          g.store.setSessionModel(thread.id, g.store.modelDefault(scope.target, backend));
        });
        g.continuity.created(thread,scope.target);
        g.forget(sourceId);
        if (destination) { g.forget(destination); await agent.unsubscribe(destination); }
        await g.notice(scope.target, `已新建只读 ${agent.label} 会话 ${thread.id}，原历史保留。`);
        return { thread, target: scope.target };
      }
      if (g.store.selected(scope.target) !== backend) await g.switchAgent(scope.target, [backend]);
      await g.requireIdle(scope.target);
      if (!valid()) throw new Error('来源已变化，未创建目标。');
      onCreating();
      const thread = await agent.create(g.project(project), mode);
      onCreated(thread, scope.target);
      g.store.setSessionModel(thread.id, g.store.modelDefault(scope.target, backend));
      const previous = g.store.binding(scope.target);
      g.store.bind(scope.target, thread.id);
      g.continuity.created(thread,scope.target);
      if (previous && previous !== thread.id) { g.forget(previous); await g.agentFor(previous).unsubscribe(previous); }
      if (announce) await g.notice(scope.target, `已新建 ${agent.label} 会话 ${thread.id}\n项目：${project}\n直接发送任务即可继续。`);
      return { thread, target: scope.target };
    }
    if (project !== g.store.group(scope.target ?? scope.chatId)) throw new Error('只能在本群项目创建会话。');
    const root = await g.messenger.send(this.g.store.target(scope.target ?? scope.chatId,scope.type), `${agent.label} · ${project} · 新会话`, valid);
    if (!root?.messageId) throw new Error('新话题根消息结果未确认，未创建 Agent 会话。');
    onTarget({ ...this.g.store.target(scope.target ?? scope.chatId,scope.type), rootMessageId: root.messageId, pendingTopic: true });
    const thread = await g.createGroupTopic(this.g.store.target(scope.target ?? scope.chatId,scope.type), { messageId: root.messageId }, project, undefined, mode, '', { backend, valid, onTarget, onCreated });
    return { thread, target: g.store.route(thread.id) };
  }
  async resume(scope, data) {
    const row = await this.sessions.get(scope, data.id);
    if (row.meta.binding_revision !== data.bindingRevision) throw new Error('会话绑定已变化，请刷新。');
    if (row.route && !isPrivateTarget(row.route)) {
      this.g.checkGroupProject(row.route.chatId, row);
      if (this.g.store.readWake(row.id)) {
        await this.g.notice(row.route, row.nativeTitle);
        return this.g.notice(scope.target, '已在原话题显示当前状态，请回原话题继续。');
      }
      await this.g.resume(row.id);
      await this.g.notice(row.route, `已接入原会话 ${row.id}，请在本话题继续。`);
      return this.g.notice(scope.target, '已在原话题回复，请回原话题继续。');
    }
    if (row.route && !sameTarget(row.route,this.g.store.target(scope.target ?? scope.chatId,scope.type))) throw new Error('会话已绑定其他入口，请从原入口继续。');
    if (scope.type === 'group') {
      const root = await this.g.messenger.send(this.g.store.target(scope.target ?? scope.chatId,scope.type), `恢复会话 ${row.id}`);
      if (!root?.messageId) throw new Error('话题根消息未确认，未恢复。');
      return this.g.createGroupTopic(this.g.store.target(scope.target ?? scope.chatId,scope.type), { messageId: root.messageId }, row.project, row, row.mode);
    }
    for (const id of [this.g.store.binding(scope.target), this.g.store.binding(scope.target, row.backend)]) if (this.busy(id)) throw new Error('当前或目标会话正在排队或执行。');
    if (this.g.store.selected(scope.target) !== row.backend) await this.g.switchAgent(scope.target, [row.backend]);
    return this.g.dispatch(scope.target, `/resume ${row.id}`, { senderId: this.g.config.ownerOpenId, chatType: 'p2p' });
  }
  visibleRun(scope, row) {
    return !!row && Object.hasOwn(this.g.config.projects, row.project) && ((scope.type === 'private' && sameAccount(row.target,this.g.store.target(scope.target ?? scope.chatId,scope.type))) ||
      (row.source !== 'task' && !isPrivateTarget(row.target) && sameChat(row.target,this.g.store.target(scope.target ?? scope.chatId,scope.type)) && row.project === this.g.store.group(scope.target ?? scope.chatId)));
  }
  run(scope, id) {
    const row = this.g.store.runRecord(id);
    if (!this.visibleRun(scope, row)) throw new Error('运行不在本入口的管理范围。');
    return row;
  }
  visibleInput(scope, row) {
    if (!row || row.inputKind !== 'model' || !row.sessionId) return false;
    return (scope.type === 'private' && sameAccount(row.target,this.g.store.target(scope.target ?? scope.chatId,scope.type))) || (!isPrivateTarget(row.target) && sameChat(row.target,this.g.store.target(scope.target ?? scope.chatId,scope.type)) && (!row.project || row.project === this.g.store.group(scope.target ?? scope.chatId)));
  }
  input(scope, id) {
    this.g.inputs.prune(); const row = this.g.store.input(id);
    if (!this.visibleInput(scope, row)) throw new Error('输入不在本入口管理范围。');
    return row;
  }
  async inputDetail(scope, id) {
    const row = this.input(scope, id);
    return this.send(scope, '保存的输入', button => [
      md(`输入消息：${esc(row.nativeMessageId ?? id)}\n状态：${esc(row.phase)}\n项目：${esc(row.project ?? '待核实')} · 会话：${esc(row.sessionId)}\n模型：${esc(row.model ?? '沿用原默认')} · 权限：${esc(row.mode)}\n到期：${time(row.expiresAt)}\n${esc(row.payload?.text?.slice(0, 1000) ?? '正文已清理')}\n图片 ${row.payload?.imageKeys?.length ?? 0} · 附件 ${row.payload?.files?.length ?? 0}`),
      ...(row.phase === 'awaiting_resume' ? [md('继续会使用原会话、原输入和新运行；绑定、模型、权限、资源或会话状态变化将拒绝。'), button('确认继续原输入', 'resume_input', { id, revision: row.revision }), button('放弃此输入', 'discard_input', { id, revision: row.revision })] : []),
      ...(['unknown', 'accepted'].includes(row.phase) ? [md('不会重发输入；仅查询准确原会话／轮次。'), button('核实原运行', 'inspect_input', { id, revision: row.revision })] : []),
      ...(row.attemptHistory?.length ? [md(`保留 ${row.attemptHistory.length} 次历史执行关联。`)] : []),
      button('返回待恢复输入', 'dashboard', { filter: 'inputs' }),
    ], () => this.visibleInput(scope, this.g.store.input(id)));
  }
  workScope(scope) { if(scope.type!=='private' || !sameAccount(scope.target,this.g.store.target(this.g.config.ownerOpenId)))throw new Error('工作项仅在本人私聊管理。'); }
  async workitems(scope,id) {
    this.workScope(scope);
    const item=id && this.g.store.workItem(id);
    if(id && !item)throw new Error('工作项不存在。');
    return this.send(scope,id?'工作项详情':'工作项与来源',button=>[
      md('write 沿用本机 full access，可改代码与测试；平台回写需本人确认。Git 提交、推送、PR、合并与部署另行授权。'),
      ...(item ? [md(`${esc(item.id)} · ${esc(item.project)}\n外部状态 ${esc(item.externalState)} · 本地 ${esc(item.state)}\n修订 ${esc(item.latestRevisionId)}\n${esc(item.error??'')}`),
        ...this.g.store.workRevisions(id).slice(-5).map(row=>md(`${esc(row.id)} · ${row.eligible?'可触发':'仅上下文'}\n${esc(row.fact?.title??'正文已过期')}`)),
        ...this.g.store.workAttempts().filter(a=>a.itemId===id).slice(-5).flatMap(a=>[md(`Attempt ${esc(a.id)} · ${esc(a.state)}\nSession ${esc(a.sessionId??'未创建')} · Turn ${esc(a.turnId??'未提交')}`),...(a.runId?[button('查看运行','run',{id:a.runId})]:[])]),
        ...this.g.store.workAttempts().filter(a=>a.itemId===id&&a.state==='completed'&&a.runId).slice(-1).map(a=>button('编辑平台回写草稿','action_form',{id,runId:a.runId})),
        ...this.g.store.externalDrafts().filter(d=>d.workItemId===id).slice(-5).flatMap(d=>[md(`回写 ${esc(d.state)} · ${esc(d.id)}`),button('查看回写／核实','action_preview',{id:d.id})]),
        ...(item.state==='awaiting_resume'?[button('本人确认恢复','resume_workitem',{id,revision:item.revision})]:[]),
        button('核实原轮次','inspect_workitem',{id,revision:item.revision}),button('停止工作项','stop_workitem',{id,revision:item.revision}),button('返回工作项','workitems')]
      : [...this.g.store.sourceBindings().flatMap(source=>[md(`${esc(source.id)} · 策略 ${source.policyRevision} · 认证 ${source.authGeneration}\n${!source.config.enabled?'来源停用':source.config.operatorPaused?'本人暂停':source.scanBackpressured?'扫描背压':source.scanUnavailable?'读取不可用':'就绪'}`),button(source.config.operatorPaused?'恢复来源':'暂停来源',source.config.operatorPaused?'resume_source':'pause_source',{id:source.id,revision:source.revision})]),
        ...this.g.store.workItemRecords().slice(-20).flatMap(row=>[md(`${esc(row.project)} · ${esc(row.state)} · ${esc(row.objectId)}`),button('查看工作项','workitems',{id:row.id})])]),
      button('返回运行面板','dashboard'),
    ],()=>scope.type==='private');
  }
  async actionForm(scope,itemId,runId,draftId) {
    this.workScope(scope);const draft=draftId&&this.g.store.externalDraft(draftId),e=this.g.workitems.resultEvidence(itemId,runId);
    if(draft&&draft.workItemId!==itemId)throw new Error('草稿对象不匹配。');
    const body=draft?.specs?.find(a=>a.kind==='comment')?.body??(Buffer.byteLength(e.run.result)<=6000?e.run.result:'');
    const options=await this.g.workitems.actionOptions(itemId,runId),stateOptions=options.filter(o=>o.kind!=='comment');
    const label=o=>o.kind==='close'?'关闭':o.kind==='reopen'?'重新打开':o.kind==='state-transition'?`状态：${o.stateName??o.stateKey} · ${o.transitionId}`:`节点：${o.nodeName??o.nodeId} · ${o.action}`;
    const selected=draft?.specs?.find(a=>a.kind!=='comment');
    return this.send(scope,'编辑平台回写草稿',button=>[
      md('评论与状态逐项记账。只会执行预览的具体动作；Git、PR 创建、合并、部署及通知另行授权。评论上限 6000 字节，超限请自行编辑，确认内容不会截断。'),
      ...stateOptions.filter(o=>o.available===false).map(o=>md(`${esc(label(o))}：必填未完成 ${esc(JSON.stringify(o.missingRequired??[]))}`)),
      cardForm('platform_draft',[cardInput('body','完整评论（留空则不评论）',body,{max:6000,multiline:true}),cardSelect('stateAction','状态动作',[['none','不修改状态'],...stateOptions.filter(o=>o.available!==false).map(o=>[o.optionId,label(o)])],selected?.optionId??selected?.kind??'none'),button('生成完整预览',draft?'edit_action':'preview_action',{id:itemId,runId,draftId,revision:draft?.revision,actionOptions:stateOptions.filter(o=>o.available!==false).map(o=>({kind:o.kind,optionId:o.optionId}))},{name:'platform_preview_submit',submit:true})]),
      button('返回工作项','workitems',{id:itemId}),
    ]);
  }
  async actionPreview(scope,id) {
    this.workScope(scope);const draft=this.g.store.externalDraft(id);if(!draft)throw new Error('草稿不存在。');
    const source=draft.sourceConfig,actions=draft.actionIds.map(a=>this.g.store.externalAction(a));
    return this.send(scope,'平台回写完整预览',button=>[
      md(`平台 ${esc(source.provider)} · Host ${esc(source.host)}\n发布账号 ${esc(source.account)} · CLI profile ${esc(source.profile)}\n容器 ${esc(source.container)} · 类型 ${esc(actions[0]?.objectType)} · ID ${esc(actions[0]?.objectId)}\n源版本 ${esc(draft.sourceRevision)} · 绑定 ${draft.bindingRevision} / 策略 ${draft.policyRevision} / 认证 ${draft.authGeneration}\n实际运行 ${esc(draft.resultRunId)}\n结果摘要 ${esc(draft.resultHash)}\n代码快照 ${esc(draft.snapshotId)}\n草稿 ${esc(draft.id)} / ${draft.revision} · ${esc(draft.state)}`),
      ...actions.flatMap(a=>[md(`动作 ${a.order+1}：${esc(a.kind)} · ${esc(a.state)}\n预期旧状态 ${esc(a.expectedRemoteState)}\n${esc(a.payload?.body??(a.kind==='comment'?'评论正文已过期':a.kind==='close'?'目标：closed':a.kind==='reopen'?'目标：open':a.kind==='state-transition'?`目标状态：${a.providerData.stateName??a.providerData.stateKey} · transition ${a.providerData.transitionId}`:`目标节点：${a.providerData.nodeName??a.providerData.nodeId} · ${a.providerData.action}`))}\n${esc(a.errorCode??'')}`),...(['unknown','sending'].includes(a.state)?[button('只读核实此动作','reconcile_action',{id:a.id,revision:a.revision,draftId:id})]:[])]),
      md('按上列顺序执行；当前动作未核实成功时停止。评论中的 god-action 标识也会原样发布，用于核实与抑制自身回复循环。平台读写之间存在并发窗口，无法保证跨平台事务。'),
      ...(draft.state==='draft'?[button('本人确认执行以上动作','confirm_action',{id,revision:draft.revision}),button('编辑并重新预览','action_form',{id:draft.workItemId,runId:draft.resultRunId,draftId:id}),button('取消草稿','cancel_action',{id,revision:draft.revision})]:[]),
      ...(['failed','partially_failed'].includes(draft.state)?[button('为剩余动作重新编辑预览','remaining_actions',{id})]:[]),
      button('返回工作项','workitems',{id:draft.workItemId}),
    ],()=>!!this.g.store.externalDraft(id));
  }
  async dashboard(scope, filter = 'all', page = 0, messageId) {
    if(filter==='workitems')return this.workitems(scope);
    if (!['all', 'active', 'queued', 'waiting', 'ended', 'delivery', 'inputs'].includes(filter)) throw new Error('未知任务筛选。');
    if (filter === 'inputs') {
      this.g.inputs.prune();
      const inputs = this.g.store.inputs().filter(row => this.visibleInput(scope, row) && ['awaiting_resume', 'unknown', 'expired', 'failed', 'cancelled'].includes(row.phase));
      const pages = Math.max(1, Math.ceil(inputs.length / PAGE)); page = Math.min(Math.max(0, page), pages - 1);
      return this.send(scope, '待恢复输入', button => [md(`${inputs.length} 条保存的输入 · 第 ${page + 1}/${pages} 页 · 不会自动执行`),
        ...inputs.slice(page * PAGE, (page + 1) * PAGE).flatMap(row => [md(`${esc(row.project ?? '待核实项目')} · ${esc(row.phase)} · ${esc(row.payload?.text?.slice(0, 100) ?? '正文已过期')}`), button('查看输入', 'input', { id: row.messageId })]),
        ...(!inputs.length ? [md('暂无待处理输入。')] : []),
        ...(page ? [button('上一页', 'dashboard', { filter, page: page - 1 })] : []),
        ...(page + 1 < pages ? [button('下一页', 'dashboard', { filter, page: page + 1 })] : []),
        button('刷新', 'dashboard', { filter, page }), button('返回运行面板', 'dashboard'),
      ], () => true, { view: 'dashboard', messageId });
    }
    const rows = this.g.store.runRecords().filter(row => this.visibleRun(scope, row)).filter(row => filter === 'all' ||
      (filter === 'active' ? ['starting', 'running', 'unknown'].includes(row.state) : filter === 'ended' ? !!row.endedAt : filter === 'delivery' ? this.g.store.deliveries(row.id).some(item => ['failed', 'unknown'].includes(item.state)) : row.state === filter));
    const pages = Math.max(1, Math.ceil(rows.length / PAGE)); page = Math.min(Math.max(0, page), pages - 1);
    return this.send(scope, '任务面板', button => [
      ...(scope.type === 'private' ? [md(this.g.evolution.summary()), button('研发工作台','workflow_list'), button('自迭代详情', 'evolution'), button('开始新任务', 'startForm'),
        ...this.g.store.inputs().filter(row => row.inputKind === 'unbound' && row.phase === 'received' && row.payload && row.expiresAt > this.now() && sameTarget(row.target, scope.target)).slice(-PAGE).flatMap(row => [md(`${row.startRequested ? '创建结果待核实，原任务已保存' : '待选项目'}：${esc(row.payload.text.slice(0, 100))}`), row.startRequested ? button('查看会话', 'center') : button('选择项目继续', 'startForm', { inputId: row.messageId })])] : []),
      md(`${scope.type === 'private' ? '全部授权入口' : '仅本群运行'} · ${rows.length} 次运行 · 第 ${page + 1}/${pages} 页`),
      cardForm('run_filter', [cardSelect('filter', '状态', [['inputs', '待恢复输入'], ['all', '全部'], ['active', '执行中 / 未确认'], ['queued', '排队'], ['waiting', '待回答'], ['ended', '已结束'], ['delivery', '交付异常']], filter), button('筛选', 'dashboardFilter', {}, { name: 'run_filter_submit', submit: true })]),
      ...rows.slice(page * PAGE, (page + 1) * PAGE).flatMap(row => [md(`**${esc(row.project)} · ${esc(row.backend)}** · ${runStates[row.state] ?? '未知'}\n${row.source === 'task' ? '定时任务' : '聊天任务'}${row.purpose === 'handoff-summary' ? ' · 交接摘要' : ''} · ${time(row.startedAt)}\n交付：${esc(this.g.store.deliveries(row.id).map(item => item.state).join('、') || '暂无')}\n${esc(row.id)}`), button('查看运行', 'run', { id: row.id })]),
      ...(!rows.length ? [md('暂无匹配运行。')] : []),
      ...(page ? [button('上一页', 'dashboard', { filter, page: page - 1 })] : []),
      ...(page + 1 < pages ? [button('下一页', 'dashboard', { filter, page: page + 1 })] : []),
      ...(scope.type==='private'?[button('工作项与来源','workitems')]:[]),button('待恢复输入', 'dashboard', { filter: 'inputs' }), button('刷新', 'dashboard', { filter, page }), button('会话中心', 'center'),
    ], () => true, { view: 'dashboard', messageId });
  }
  async runDetail(scope, id) {
    const row = this.run(scope, id), items = this.g.store.deliveries(id);
    const requests = [...this.g.pending.entries()].filter(([, request]) => request.sessionId === row.sessionId && request.runId === row.turnId);
    return this.send(scope, '运行详情', button => [
      md(`**${esc(row.project)} · ${esc(row.backend)} · ${runStates[row.state] ?? '未知'}**\n运行：${esc(id)}\n会话：${esc(row.sessionId ?? '尚未确认')}\n模型：${esc(row.model ?? '未知')}\n开始：${time(row.startedAt)}\n交付：${esc(items.map(item => item.state).join('、') || '暂无')}${row.handoffId ? `\n交接：${esc(row.handoffId)}` : ''}${row.collaborationId ? `\n协作：${esc(row.collaborationId)} · ${esc(row.label)}` : ''}`),
      ...requests.map(([token, request]) => md(`待回答：${esc(JSON.stringify(request.details).slice(0, 900))}\n请在原会话按原提示使用 ${request.kind === 'question' ? '/answer' : '/approve 或 /deny'} ${esc(token)}`)),
      button('查看完整结果与交互', 'runText', { id }),
      ...(row.inputId && this.visibleInput(scope, this.g.store.input(row.inputId)) ? [button('查看原输入', 'input', { id: row.inputId })] : []),
      ...(row.state === 'queued' ? [button('取消排队', 'cancelRun', { id })] : []),
      ...(['running', 'waiting', 'starting', 'unknown'].includes(row.state) && !row.executionEnded ? [button('停止此运行', 'stopRun', { id, turnId: row.turnId, bindingRevision: row.sessionId ? this.g.store.sessionMetadata(row.sessionId)?.binding_revision : undefined })] : []),
      ...(row.endedAt && items.length ? [button('补发到原目标', 'resend', { id })] : []),
      button('返回任务面板', 'dashboard'),
    ], () => this.visibleRun(scope, this.g.store.runRecord(id)));
  }
  async stopRun(scope, data) {
    const row = this.run(scope, data.id);
    if (row.executionEnded || (row.endedAt && row.state !== 'unknown')) throw new Error('此运行已结束，未停止其他任务。');
    if (row.source === 'workitem') return this.g.workitems.stop(row.workItemId,'从运行面板停止工作项。',row.attemptId);
    if (row.source === 'collaboration') return this.g.collaborations.pauseRun(row.id, '从任务面板停止协作运行。');
    if (row.source === 'task') {
      if (!this.g.scheduler) throw new Error('定时任务调度器不可用。');
      return this.g.notice(scope.target, await this.g.scheduler.stop(row.taskId, row.id));
    }
    if (!row.sessionId || !row.turnId || row.turnId !== data.turnId) throw new Error('原执行轮次尚未确认，未停止其他任务。');
    const check = () => {
      const route = this.g.store.route(row.sessionId), meta = this.g.store.sessionMetadata(row.sessionId);
      if (!sameTarget(route, row.target) || this.g.store.binding(row.target) !== row.sessionId || meta?.binding_revision !== data.bindingRevision || !this.visibleRun(scope, row)) throw new Error('原运行绑定已变化，未停止其他任务。');
    };
    check();
    const thread = await this.g.read(row.sessionId), active = this.g.activeTurn(thread);
    check();
    if (active?.id !== row.turnId) throw new Error('原轮次已结束或当前是另一轮，未停止其他任务。');
    this.g.cancelArtifacts(row.sessionId, row.turnId);
    await this.g.agentFor(row.sessionId).interrupt(row.sessionId, row.turnId);
    await this.g.notice(scope.target, '已请求停止所选运行，等待 Agent 确认。');
  }
  async handle({ scope, operation, data, view, messageId }, form) {
    if(operation==='discoveryView'||operation==='discoveryRefresh')return this.discoveryView(scope,operation==='discoveryRefresh');
    if(operation==='historyDiscover')return this.historyDiscover(scope,data.input??{projectId:form.projectId,instanceId:form.instanceId,limit:5});
    if(operation==='historyRead')return this.historyRead(scope,data);
    if(operation==='historyAnalyze'){const result=await this.continuityManagement.analyze(scope,data.input);return this.historyAnalysis(scope,result.runId);}
    if(operation==='historyAnalysis')return this.historyAnalysis(scope,data.runId);
    if(operation==='historyResume'){const result=await this.continuityManagement.resume(scope,data.input);return this.g.say(scope.target,`原生恢复状态：${result.state}`);}
    if(operation==='continuityList')return this.continuityList(scope,data.filter??{});
    if(operation==='continuityDelivery')return this.continuityList(scope,{deliveryId:form.deliveryId});
    if(operation==='continuityDetail')return this.continuityDetail(scope,data.row);
    if(operation==='continuityAction')return this.continuityDetail(scope,await this.continuityManagement.action(scope,data.logicalId,data.input));
    if(operation==='continuityConfigure'){
      const policy={mode:form.mode,thresholdPercent:Number(form.thresholdPercent)},input={policy,expectedRevision:data.row.revision,requestKey:data.requestKey};
      const result=data.row.logicalId?await this.continuityManagement.action(scope,data.row.logicalId,{...input,action:'configure'}):await this.continuityManagement.enable(scope,{...input,ownerRef:data.row.ownerRef});
      return this.continuityDetail(scope,result);
    }
    if (!this.validScope(scope) || !form || typeof form !== 'object' || Array.isArray(form)) throw new Error('管理入口或表单已失效。');
    if(operation.startsWith('workflow_remote_')){try{const result=await workbenchDecision(this,scope,operation,data,form);return result??workbenchCard(this,scope,data.id);}catch(error){await this.g.notice(scope.target,this.g.safeError(error));return workbenchCard(this,scope,data.id);}}
    if(['action_form','action_preview','preview_action','edit_action','confirm_action','cancel_action','reconcile_action','remaining_actions'].includes(operation)) {
      this.workScope(scope);
      if(operation==='action_form')return this.actionForm(scope,data.id,data.runId,data.draftId);
      if(operation==='action_preview')return this.actionPreview(scope,data.id);
      if(operation==='preview_action'||operation==='edit_action') {
        if(typeof form.body!=='string'||typeof form.stateAction!=='string')throw new Error('草稿表单不完整。');
        const selected=form.stateAction==='none'?null:data.actionOptions?.find(o=>o.optionId===form.stateAction);
        if(form.stateAction!=='none'&&!selected)throw new Error('动作选项与原表单不匹配。');
        const specs=[...(form.body.trim()?[{kind:'comment',body:form.body}]:[]),...(selected?[{kind:selected.kind,optionId:selected.optionId}]:[])];
        const draft=operation==='edit_action'?await this.g.workitems.editAction(data.draftId,data.revision,specs):await this.g.workitems.previewAction(data.id,data.runId,specs);
        return this.actionPreview(scope,draft.id);
      }
      if(operation==='confirm_action')await this.g.workitems.confirmAction(data.id,data.revision);
      if(operation==='cancel_action')this.g.workitems.cancelAction(data.id,data.revision);
      if(operation==='reconcile_action'){await this.g.workitems.reconcileAction(data.id,data.revision);return this.actionPreview(scope,data.draftId);}
      if(operation==='remaining_actions') {
        const draft=this.g.store.externalDraft(data.id);if(!draft||!['failed','partially_failed'].includes(draft.state))throw new Error('草稿状态已变化。');
        const remaining=draft.actionIds.map(a=>this.g.store.externalAction(a)).filter(a=>!['delivered','state_satisfied'].includes(a.state));
        const specs=remaining.map(a=>({kind:a.kind,...(a.kind==='comment'?{body:draft.specs.find(s=>s.kind==='comment').body}:{}),...(a.providerData?.optionId?{optionId:a.providerData.optionId}:{})}));
        const next=await this.g.workitems.previewAction(draft.workItemId,draft.resultRunId,specs);return this.actionPreview(scope,next.id);
      }
      return this.actionPreview(scope,data.id);
    }
    if(['workitems','inspect_workitem','resume_workitem','stop_workitem','pause_source','resume_source'].includes(operation)) {
      this.workScope(scope);
      if(operation==='inspect_workitem'){const row=this.g.store.workItem(data.id);if(!row || row.revision!==data.revision)throw new Error('工作项已变化。');await this.g.workitems.reconcile(data.id);}
      if(operation==='resume_workitem')await this.g.workitems.resume(data.id,data.revision);
      if(operation==='stop_workitem') { const row=this.g.store.workItem(data.id);if(!row || row.revision!==data.revision)throw new Error('工作项已变化。');await this.g.workitems.stop(data.id); }
      if(['pause_source','resume_source'].includes(operation))this.g.workitems.pauseSource(data.id,data.revision,operation==='pause_source');
      return this.workitems(scope,['pause_source','resume_source'].includes(operation)?undefined:data.id);
    }
    if (operation === 'collabList') return this.g.collaborations.list(scope, data.page, view === 'collaborationList' ? messageId : undefined);
    if (operation.startsWith('collab')) return this.g.collaborations.handle(scope, operation, data, form);
    switch (operation) {
      case 'helpAll': return this.g.notice(scope.target, this.g.privateHelpAll(), '私聊完整命令');
      case 'agentPicker': return this.agentPicker(scope);
      case 'selectAgent': return this.g.serialize(scope.target, () => this.g.switchAgent(scope.target, [data.backend]));
      case 'bindGroupProject':
        this.g.project(data.project);
        this.g.store.bindGroup(scope.target, data.project);
        return this.g.notice(scope.target, `此群已绑定项目 ${data.project}。\n@机器人提问创建只读话题；/new 创建可写话题；/sessions 查看历史。`);
      case 'workflow_list': return workbenchCard(this,scope);
      case 'workflow_detail': return workbenchCard(this,scope,data.id);
      case 'workflow_open': if(scope.type!=='private')throw new Error('仅本人私聊可打开。');if(data.id&&!this.g.workflow.room2.owns(data.id))this.g.workflow.row(data.id);await openDesktop(data.id);return this.g.notice(scope.target,'已请求在运行 Darwin 的本机打开工作台；原任务保留。');
      case 'workflow_action': if(scope.type!=='private')throw new Error('仅本人私聊可操作。');if(data.action==='pause')await this.g.workflow.pause(data.id,data.revision);else if(data.action==='continue')await this.g.workflow.continue(data.id,data.revision);else if(data.action==='inspect')await this.g.workflow.inspect(data.id);else throw new Error('该动作须在完整工作台确认。');return workbenchCard(this,scope,data.id);
      case 'room2_message': {
        if(scope.type!=='private')throw new Error('仅本人私聊可操作。');
        if(typeof form?.text!=='string'||!form.text.trim())throw new Error('请填写发送到小黑屋的消息。');
        const text=form.text.trim(),mentions=/@\w/.test(text)?undefined:['coordinator'];
        this.g.workflow.room2.postMessage(data.id,{senderKind:'user',senderName:'user',text,...(mentions?{mentions}:{}),requestKey:randomUUID()});
        return workbenchCard(this,scope,data.id);
      }
      case 'startForm': return this.startForm(scope, data.inputId);
      case 'start_task': return this.g.serialize(scope.target, () => this.startTask(scope, data, form));
      case 'recover_session': return this.g.serialize(scope.target, () => this.recoverSession(scope, data));
      case 'continue_task': return this.g.serialize(scope.target, () => this.continueTask(scope, data));
      case 'evolution': if (scope.type !== 'private') throw new Error('仅本人私聊可查看。'); return this.send(scope, '自迭代', button => [md(esc(this.g.evolution.describe())), button('刷新', 'evolution'), button('返回任务', 'dashboard')]);
      case 'center': return this.center(scope, data.filters, data.page, data.snapshot);
      case 'centerFilter': return this.center(scope, { ...data.filters, ...Object.fromEntries(['project', 'agent', 'query', 'favorite', 'archive'].filter(key => Object.hasOwn(form, key)).map(key => [key, form[key]])) });
      case 'session': return this.session(scope, data.id);
      case 'newForm': return this.newForm(scope);
      case 'new': return this.g.serialize(scope.target, () => this.create(scope, scope.type === 'group' ? this.g.store.group(scope.target ?? scope.chatId) : form.project, form.agent));
      case 'resume': return this.g.serialize(this.g.store.route(data.id) ?? scope.target, () => this.resume(scope, data));
      case 'status': { const row = await this.sessions.get(scope, data.id); return this.g.say(scope.target, `${row.backend} · ${row.id}\n${sessionStatus(row.status)}\n${row.turns?.at(-1)?.items?.filter(item => item.type === 'agentMessage').map(item => extractFiles(item.text).text).join('\n') || row.preview || '暂无回复。'}`); }
      case 'organize': return this.g.serialize(this.g.store.route(data.id) ?? scope.target, async () => {
        await this.sessions.organize(scope, data.id, data.revision, data.field === 'title' ? { title: form.title ?? '' } : data.patch);
        return this.session(scope, data.id);
      });
      case 'input': return this.inputDetail(scope, data.id);
      case 'resume_input': { const row = this.input(scope, data.id); await this.g.resumeInput(row.messageId, data.revision, this.g.config.ownerOpenId); return this.inputDetail(scope, data.id); }
      case 'discard_input': this.input(scope, data.id); this.g.inputs.discard(data.id, data.revision); return this.inputDetail(scope, data.id);
      case 'inspect_input': { const row = this.input(scope, data.id); if (row.revision !== data.revision) throw new Error('输入已变化，请刷新。'); const session = await this.g.read(row.sessionId); const turn = session.turns?.find(turn => turn.id === row.turnId); return this.g.notice(scope.target, turn ? `原轮次 ${turn.id}：${turn.status}` : '未找到可确认的准确原轮次；保留未知状态，不重发。'); }
      case 'dashboard': return this.dashboard(scope, data.filter, data.page, view === 'dashboard' ? messageId : undefined);
      case 'dashboardFilter': return this.dashboard(scope, form.filter, 0, view === 'dashboard' ? messageId : undefined);
      case 'run': return this.runDetail(scope, data.id);
      case 'runText': {
        const row = this.run(scope, data.id);
        await this.g.say(scope.target, this.g.runs.describe(row.id));
        for (const [token, request] of this.g.pending) if (request.sessionId === row.sessionId && request.runId === row.turnId) await this.g.say(scope.target, `请在原会话回答请求 ${token}\n${JSON.stringify(request.details, null, 2)}`);
        return;
      }
      case 'cancelRun': { const row = this.run(scope, data.id);if(row.source==='workitem')return this.g.workitems.stop(row.workItemId,'从运行面板停止工作项。',row.attemptId); if (row.source === 'collaboration') return this.g.collaborations.pauseRun(row.id, '从任务面板取消协作排队。', true); } this.g.runs.cancel(data.id); return this.runDetail(scope, data.id);
      case 'stopRun': return this.stopRun(scope, data);
      case 'resend': this.run(scope, data.id); return this.g.notice(scope.target, await this.g.runs.resend(data.id));
      case 'handoffs': return this.g.handoffs.list(scope);
      case 'handoffSetup': return this.g.handoffs.setup(scope, data.id);
      default: return this.g.handoffs.handle(scope, operation, data, form);
    }
  }
}
