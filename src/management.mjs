import { randomBytes } from 'node:crypto';
import { Sessions } from './sessions.mjs';
import { backendOf } from './agents/identity.mjs';
import { chatOf, keyOf, sameTarget } from './target.mjs';
import { sessionStatus } from './presentation.mjs';
import { extractFiles } from './artifacts.mjs';
import { managementCard, actionButton, buttonRow, cardForm, cardInput, cardSelect, cardMarkdown as md, escapeCardText as esc } from './feishu/cards.mjs';

const PAGE = 5, TTL = 30 * 60 * 1000;
const time = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '未知';
const runStates = { starting: '准备中', queued: '排队', running: '执行中', waiting: '待回答', unknown: '结果未确认', completed: '已完成', interrupted: '已停止', failed: '失败', cancelled: '已取消' };

export class Management {
  constructor({ gateway, now = Date.now }) {
    this.g = gateway; this.now = now; this.actions = new Map(); this.operations = new Set();
    this.sessions = new Sessions(gateway);
  }
  scope(target, context) {
    if (context.senderId !== this.g.config.ownerOpenId) throw new Error('管理界面仅配置的本人可操作。');
    const chatId = chatOf(target);
    if (context.chatType === 'group' || (context.chatType !== 'p2p' && typeof target !== 'string')) {
      if (!this.g.store.group(chatId)) throw new Error('请先在本群 /bind 项目名。');
      return { type: 'group', chatId, target };
    }
    if (context.chatType !== 'p2p') throw new Error('无法确认管理入口。');
    return { type: 'private', chatId, target };
  }
  validScope(scope) { return !this.g.stopped && (scope.type === 'private' || !!this.g.store.group(scope.chatId)); }
  prune() {
    for (const [token, row] of this.actions) if (row.expiresAt <= this.now()) this.actions.delete(token);
    while (this.actions.size > 2000) this.actions.delete(this.actions.keys().next().value);
  }
  async send(scope, title, build, valid = () => true, { view, messageId } = {}) {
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
    if (['collaboration', 'collaborationList'].includes(view) && messageId) for (const [key, row] of this.actions) if (row.messageId === messageId && row.scope.chatId === scope.chatId) this.actions.delete(key);
    const allowed = () => this.validScope(scope) && valid();
    const result = messageId
      ? await this.g.messenger.updateCard(scope.target, messageId, card, allowed)
      : await this.g.messenger.card(scope.target, card, allowed);
    if (!result?.messageId) throw new Error('未确认管理卡片消息 ID，请重新打开。');
    if (messageId && result.messageId !== messageId) throw new Error('卡片更新结果未确认，请重新发送 /dashboard。');
    if (!valid() || !this.validScope(scope)) return result;
    for (const [token, row] of pending) this.actions.set(token, { ...row, messageId: result.messageId });
    this.prune(); this.g.touchReadTopic(scope.target);
    return result;
  }
  receive(event) {
    if (event?.operator?.open_id !== this.g.config.ownerOpenId || this.g.stopped) return;
    const token = event.action?.value?.token;
    if (typeof token !== 'string') return;
    this.prune();
    const row = this.actions.get(token);
    if (!row || row.scope.chatId !== event.context?.open_chat_id || row.messageId !== event.context?.open_message_id) return;
    if (row.view === 'collaborationList' && row.operation === 'collabList' || row.view === 'collaboration' && row.operation !== 'collabText' || row.view === 'dashboard' && ['dashboard', 'dashboardFilter'].includes(row.operation)) {
      // Invalidate this rendered page before IO; stale siblings cannot overwrite its replacement.
      for (const [key, action] of this.actions) if (action.messageId === row.messageId && action.scope.chatId === row.scope.chatId) this.actions.delete(key);
    } else this.actions.delete(token);
    // A switch drains agent output; it must not await its own control operation.
    const work = this.g.enqueue(row.scope.target, () => this.handle(row, event.action?.form_value ?? {}), undefined, true, false);
    this.operations.add(work);
    void work.finally(() => this.operations.delete(work)).catch(() => {});
    return work;
  }
  async command(target, text, context) {
    const scope = this.scope(target, context);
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
      cardForm('rename_session', [cardInput('title', '自定义名称（留空恢复原名）', meta.title, { max: 120 }), button('保存名称', 'organize', { id, revision: meta.revision, field: 'title' }, { name: 'rename_submit', submit: true })]),
      button(meta.favorite ? '取消收藏' : '收藏', 'organize', { id, revision: meta.revision, patch: { favorite: !meta.favorite } }),
      button(meta.archived ? '取消归档' : '归档', 'organize', { id, revision: meta.revision, patch: { archived: !meta.archived } }),
      button('交给另一 Agent', 'handoffSetup', { id }), button('交接关联', 'handoffList', { sessionId: id }), button('返回会话中心', 'center'),
    ], () => this.sessions.allowed(scope, id));
  }
  async newForm(scope) {
    return this.send(scope, '新建会话', button => [md(scope.type === 'group' ? `在本群新建独立可写话题 · 项目 ${esc(this.g.store.group(scope.chatId))}` : '选择项目和 Agent，新建独立会话。原历史保留。'), cardForm('new_session', [
      ...(scope.type === 'private' ? [cardSelect('project', '项目', Object.keys(this.g.config.projects).map(key => [key, key]), Object.keys(this.g.config.projects)[0])] : []),
      cardSelect('agent', 'Agent', [...this.g.agents].filter(([id]) => scope.type === 'private' || id !== 'claude').map(([id, a]) => [id, a.label]), scope.type === 'group' ? this.g.store.groupAgent(scope.chatId) : this.g.store.selected(scope.target)),
      button('创建', 'new', {}, { name: 'new_submit', submit: true, primary: true }),
    ])]);
  }
  busy(id) { return id && this.g.store.runRecords().some(row => row.sessionId === id && !row.executionEnded && ['queued', 'starting', 'running', 'waiting', 'unknown'].includes(row.state)); }
  async create(scope, project, backend, { mode = 'write', onTarget = () => {}, onCreated = () => {}, valid = () => true } = {}) {
    const g = this.g, agent = g.agents.get(backend);
    g.project(project);
    if (!agent?.available || (scope.type === 'group' && backend === 'claude') || (mode === 'read' && !agent.capabilities.readOnly)) throw new Error('目标 Agent 不支持此入口或模式。');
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
        g.forget(sourceId);
        if (destination) { g.forget(destination); await agent.unsubscribe(destination); }
        await g.notice(scope.target, `已新建只读 ${agent.label} 会话 ${thread.id}，原历史保留。`);
        return { thread, target: scope.target };
      }
      if (g.store.selected(scope.target) !== backend) await g.switchAgent(scope.target, [backend]);
      await g.requireIdle(scope.target);
      if (!valid()) throw new Error('来源已变化，未创建目标。');
      const thread = await agent.create(g.project(project), mode);
      onCreated(thread, scope.target);
      g.store.setSessionModel(thread.id, g.store.modelDefault(scope.target, backend));
      const previous = g.store.binding(scope.target);
      g.store.bind(scope.target, thread.id);
      if (previous && previous !== thread.id) { g.forget(previous); await g.agentFor(previous).unsubscribe(previous); }
      await g.notice(scope.target, `已新建 ${agent.label} 会话 ${thread.id}\n项目：${project}\n直接发送任务即可继续。`);
      return { thread, target: scope.target };
    }
    if (project !== g.store.group(scope.chatId)) throw new Error('只能在本群项目创建会话。');
    const root = await g.messenger.send(scope.chatId, `${agent.label} · ${project} · 新会话`, valid);
    if (!root?.messageId) throw new Error('新话题根消息结果未确认，未创建 Agent 会话。');
    onTarget({ chatId: scope.chatId, rootMessageId: root.messageId });
    const thread = await g.createGroupTopic(scope.chatId, { messageId: root.messageId }, project, undefined, mode, '', { backend, valid, onTarget, onCreated });
    return { thread, target: g.store.route(thread.id) };
  }
  async resume(scope, data) {
    const row = await this.sessions.get(scope, data.id);
    if (row.meta.binding_revision !== data.bindingRevision) throw new Error('会话绑定已变化，请刷新。');
    if (row.route && typeof row.route !== 'string') {
      this.g.checkGroupProject(row.route.chatId, row);
      if (this.g.store.readWake(row.id)) {
        await this.g.notice(row.route, row.nativeTitle);
        return this.g.notice(scope.target, '已在原话题显示当前状态，请回原话题继续。');
      }
      await this.g.resume(row.id);
      await this.g.notice(row.route, `已接入原会话 ${row.id}，请在本话题继续。`);
      return this.g.notice(scope.target, '已在原话题回复，请回原话题继续。');
    }
    if (row.route && row.route !== scope.target) throw new Error('会话已绑定其他入口，请从原入口继续。');
    if (scope.type === 'group') {
      const root = await this.g.messenger.send(scope.chatId, `恢复会话 ${row.id}`);
      if (!root?.messageId) throw new Error('话题根消息未确认，未恢复。');
      return this.g.createGroupTopic(scope.chatId, { messageId: root.messageId }, row.project, row, row.mode);
    }
    for (const id of [this.g.store.binding(scope.target), this.g.store.binding(scope.target, row.backend)]) if (this.busy(id)) throw new Error('当前或目标会话正在排队或执行。');
    if (this.g.store.selected(scope.target) !== row.backend) await this.g.switchAgent(scope.target, [row.backend]);
    return this.g.dispatch(scope.target, `/resume ${row.id}`, { senderId: this.g.config.ownerOpenId, chatType: 'p2p' });
  }
  visibleRun(scope, row) {
    return !!row && Object.hasOwn(this.g.config.projects, row.project) && (scope.type === 'private' ||
      (row.source !== 'task' && typeof row.target === 'object' && row.target?.chatId === scope.chatId && row.project === this.g.store.group(scope.chatId)));
  }
  run(scope, id) {
    const row = this.g.store.runRecord(id);
    if (!this.visibleRun(scope, row)) throw new Error('运行不在本入口的管理范围。');
    return row;
  }
  async dashboard(scope, filter = 'all', page = 0, messageId) {
    if (!['all', 'active', 'queued', 'waiting', 'ended', 'delivery'].includes(filter)) throw new Error('未知任务筛选。');
    const rows = this.g.store.runRecords().filter(row => this.visibleRun(scope, row)).filter(row => filter === 'all' ||
      (filter === 'active' ? ['starting', 'running', 'unknown'].includes(row.state) : filter === 'ended' ? !!row.endedAt : filter === 'delivery' ? this.g.store.deliveries(row.id).some(item => ['failed', 'unknown'].includes(item.state)) : row.state === filter));
    const pages = Math.max(1, Math.ceil(rows.length / PAGE)); page = Math.min(Math.max(0, page), pages - 1);
    return this.send(scope, '任务面板', button => [
      md(`${scope.type === 'private' ? '全部授权入口' : '仅本群运行'} · ${rows.length} 次运行 · 第 ${page + 1}/${pages} 页`),
      cardForm('run_filter', [cardSelect('filter', '状态', [['all', '全部'], ['active', '执行中 / 未确认'], ['queued', '排队'], ['waiting', '待回答'], ['ended', '已结束'], ['delivery', '交付异常']], filter), button('筛选', 'dashboardFilter', {}, { name: 'run_filter_submit', submit: true })]),
      ...rows.slice(page * PAGE, (page + 1) * PAGE).flatMap(row => [md(`**${esc(row.project)} · ${esc(row.backend)}** · ${runStates[row.state] ?? '未知'}\n${row.source === 'task' ? '定时任务' : '聊天任务'}${row.purpose === 'handoff-summary' ? ' · 交接摘要' : ''} · ${time(row.startedAt)}\n交付：${esc(this.g.store.deliveries(row.id).map(item => item.state).join('、') || '暂无')}\n${esc(row.id)}`), button('查看运行', 'run', { id: row.id })]),
      ...(!rows.length ? [md('暂无匹配运行。')] : []),
      ...(page ? [button('上一页', 'dashboard', { filter, page: page - 1 })] : []),
      ...(page + 1 < pages ? [button('下一页', 'dashboard', { filter, page: page + 1 })] : []),
      button('刷新', 'dashboard', { filter, page }), button('会话中心', 'center'),
    ], () => true, { view: 'dashboard', messageId });
  }
  async runDetail(scope, id) {
    const row = this.run(scope, id), items = this.g.store.deliveries(id);
    const requests = [...this.g.pending.entries()].filter(([, request]) => request.sessionId === row.sessionId && request.runId === row.turnId);
    return this.send(scope, '运行详情', button => [
      md(`**${esc(row.project)} · ${esc(row.backend)} · ${runStates[row.state] ?? '未知'}**\n运行：${esc(id)}\n会话：${esc(row.sessionId ?? '尚未确认')}\n模型：${esc(row.model ?? '未知')}\n开始：${time(row.startedAt)}\n交付：${esc(items.map(item => item.state).join('、') || '暂无')}${row.handoffId ? `\n交接：${esc(row.handoffId)}` : ''}${row.collaborationId ? `\n协作：${esc(row.collaborationId)} · ${esc(row.label)}` : ''}`),
      ...requests.map(([token, request]) => md(`待回答：${esc(JSON.stringify(request.details).slice(0, 900))}\n请在原会话按原提示使用 ${request.kind === 'question' ? '/answer' : '/approve 或 /deny'} ${esc(token)}`)),
      button('查看完整结果与交互', 'runText', { id }),
      ...(row.state === 'queued' ? [button('取消排队', 'cancelRun', { id })] : []),
      ...(['running', 'waiting', 'starting', 'unknown'].includes(row.state) && !row.executionEnded ? [button('停止此运行', 'stopRun', { id, turnId: row.turnId, bindingRevision: row.sessionId ? this.g.store.sessionMetadata(row.sessionId)?.binding_revision : undefined })] : []),
      ...(row.endedAt && items.length ? [button('补发到原目标', 'resend', { id })] : []),
      button('返回任务面板', 'dashboard'),
    ], () => this.visibleRun(scope, this.g.store.runRecord(id)));
  }
  async stopRun(scope, data) {
    const row = this.run(scope, data.id);
    if (row.executionEnded || (row.endedAt && row.state !== 'unknown')) throw new Error('此运行已结束，未停止其他任务。');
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
    if (!this.validScope(scope) || !form || typeof form !== 'object' || Array.isArray(form)) throw new Error('管理入口或表单已失效。');
    if (operation === 'collabList') return this.g.collaborations.list(scope, data.page, view === 'collaborationList' ? messageId : undefined);
    if (operation.startsWith('collab')) return this.g.collaborations.handle(scope, operation, data, form);
    switch (operation) {
      case 'center': return this.center(scope, data.filters, data.page, data.snapshot);
      case 'centerFilter': return this.center(scope, { ...data.filters, ...Object.fromEntries(['project', 'agent', 'query', 'favorite', 'archive'].filter(key => Object.hasOwn(form, key)).map(key => [key, form[key]])) });
      case 'session': return this.session(scope, data.id);
      case 'newForm': return this.newForm(scope);
      case 'new': return this.g.serialize(scope.target, () => this.create(scope, scope.type === 'group' ? this.g.store.group(scope.chatId) : form.project, form.agent));
      case 'resume': return this.g.serialize(this.g.store.route(data.id) ?? scope.target, () => this.resume(scope, data));
      case 'status': { const row = await this.sessions.get(scope, data.id); return this.g.say(scope.target, `${row.backend} · ${row.id}\n${sessionStatus(row.status)}\n${row.turns?.at(-1)?.items?.filter(item => item.type === 'agentMessage').map(item => extractFiles(item.text).text).join('\n') || row.preview || '暂无回复。'}`); }
      case 'organize': return this.g.serialize(this.g.store.route(data.id) ?? scope.target, async () => {
        await this.sessions.organize(scope, data.id, data.revision, data.field === 'title' ? { title: form.title ?? '' } : data.patch);
        return this.session(scope, data.id);
      });
      case 'dashboard': return this.dashboard(scope, data.filter, data.page, view === 'dashboard' ? messageId : undefined);
      case 'dashboardFilter': return this.dashboard(scope, form.filter, 0, view === 'dashboard' ? messageId : undefined);
      case 'run': return this.runDetail(scope, data.id);
      case 'runText': {
        const row = this.run(scope, data.id);
        await this.g.say(scope.target, this.g.runs.describe(row.id));
        for (const [token, request] of this.g.pending) if (request.sessionId === row.sessionId && request.runId === row.turnId) await this.g.say(scope.target, `请在原会话回答请求 ${token}\n${JSON.stringify(request.details, null, 2)}`);
        return;
      }
      case 'cancelRun': { const row = this.run(scope, data.id); if (row.source === 'collaboration') return this.g.collaborations.pauseRun(row.id, '从任务面板取消协作排队。', true); } this.g.runs.cancel(data.id); return this.runDetail(scope, data.id);
      case 'stopRun': return this.stopRun(scope, data);
      case 'resend': this.run(scope, data.id); return this.g.notice(scope.target, await this.g.runs.resend(data.id));
      case 'handoffs': return this.g.handoffs.list(scope);
      case 'handoffSetup': return this.g.handoffs.setup(scope, data.id);
      default: return this.g.handoffs.handle(scope, operation, data, form);
    }
  }
}
