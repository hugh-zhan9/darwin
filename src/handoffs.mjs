import { randomUUID, createHash } from 'node:crypto';
import { backendOf } from './agents/identity.mjs';
import { supportsGroupDefault } from './agents/registry.mjs';
import { chatOf, sameTarget, isPrivateTarget, sameChat, sameAccount } from './target.mjs';
import { boundedText } from './sessions.mjs';
import { cardForm, cardInput, cardSelect, cardMarkdown as md, escapeCardText as esc } from './feishu/cards.mjs';

export const SUMMARY_FIELDS = [['goal', '目标'], ['progress', '进展'], ['changes', '修改'], ['verification', '验证'], ['remaining', '遗留事项']];
const statuses = { preparing: '正在生成摘要', ready: '待确认', starting: '正在创建目标', started: '已开始交接', cancelled: '已取消', failed: '失败', unknown: '结果未确认', expired: '草稿已过期' };
const sameRoute = (a, b) => sameTarget(a, b) && (isPrivateTarget(a) || a.rootMessageId === b.rootMessageId);
export function parseSummary(raw) {
  let value;
  try { value = JSON.parse(raw.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, '$1')); }
  catch { throw new Error('摘要格式无效，请重新生成；未启动目标 Agent。'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== SUMMARY_FIELDS.length || SUMMARY_FIELDS.some(([key]) => !Object.hasOwn(value, key))) throw new Error('摘要缺少约定字段，未启动目标 Agent。');
  return Object.fromEntries(SUMMARY_FIELDS.map(([key]) => [key, boundedText(value[key], 1000, { multiline: true })]));
}
export const summaryText = summary => SUMMARY_FIELDS.map(([key, label]) => `${label}\n${summary[key]}`).join('\n\n');

export class Handoffs {
  constructor({ gateway, now = Date.now }) { this.g = gateway; this.now = now; }
  get store() { return this.g.store; }
  get management() { return this.g.management; }
  preview(row) { return { type: row.previewType, chatId: chatOf(row.previewTarget), target: row.previewTarget }; }
  executionScope(row) { return { type: isPrivateTarget(row.sourceTarget) ? 'private' : 'group', chatId: chatOf(row.sourceTarget), target: row.sourceTarget }; }
  destination(row) { return isPrivateTarget(row.sourceTarget) ? '来源所在私聊 · 新独立会话' : `来源群 ${row.sourceTarget.chatId} · 新独立话题`; }
  visible(scope, row) {
    return !!row && Object.hasOwn(this.g.config.projects, row.project) && this.management.sessions.allowed(scope, row.sourceId) &&
      ((scope.type === 'private' && sameAccount(this.store.target(scope.target ?? scope.chatId,scope.type),row.sourceTarget)) || (!isPrivateTarget(row.sourceTarget) && sameChat(row.sourceTarget,this.store.target(scope.target ?? scope.chatId,scope.type)) && row.project === this.store.group(scope.target ?? scope.chatId)));
  }
  row(scope, id) {
    this.prune();
    const row = this.store.handoff(id);
    if (!this.visible(scope, row)) throw new Error('交接不在本入口的管理范围。');
    return row;
  }
  prune() {
    for (const row of this.store.handoffRecords()) if (row.expiresAt <= this.now() && (row.summary || row.task || row.rawSummary)) {
      this.store.updateHandoff(row.id, row.revision, [row.state], { summary: null, task: null, rawSummary: null, ...(row.state === 'ready' ? { state: 'expired' } : {}) });
    }
  }
  recover() {
    for (const row of this.store.handoffRecords()) if (['preparing', 'starting'].includes(row.state)) {
      this.store.updateHandoff(row.id, row.revision, [row.state], { state: 'unknown', error: '网关重启前的交接结果未确认；未自动继续或重发。' });
    }
    this.prune();
  }
  preparing(id) { return this.store.handoffRecords().find(row => row.sourceId === id && row.state === 'preparing'); }
  reservedTarget(id) { return this.store.handoffRecords().find(row => row.targetId === id && row.state === 'starting'); }
  async reconcile(id, session) {
    const row = this.preparing(id);
    if (!row || session.status.type !== 'idle' || !row.summaryRunId) return;
    const record = this.store.runRecord(row.summaryRunId);
    if (!record?.turnId || ['queued', 'starting'].includes(record.state)) return;
    const turn = session.turns?.find(item => item.id === record.turnId);
    if (turn?.status === 'inProgress') return;
    if (turn && ['completed', 'failed', 'interrupted'].includes(turn.status)) {
      if (turn.status === 'completed' && !row.rawSummary) {
        const text = turn.items?.findLast(item => item.type === 'agentMessage')?.text;
        if (text) this.message(record, { runId: record.turnId, text });
        else { this.failed({ ...record, state: 'unknown' }); return; }
      }
      await this.completed(record, { runId: record.turnId, status: turn.status }, false);
    } else this.failed({ ...record, state: 'unknown' });
  }
  async source(scope, id) {
    const row = await this.management.sessions.get(scope, id);
    if (!row.route || !this.g.isActive(id)) throw new Error('请先在来源的原入口继续此会话，再发起交接。');
    if (row.status.type !== 'idle' || this.g.activeTurn(row) || this.management.busy(id)) throw new Error('来源正在执行、排队或状态未确认，请先等待或停止。');
    return row;
  }
  targets(source) {
    return [...this.g.agents].filter(([id, agent]) => id !== source.backend && agent.available &&
      (isPrivateTarget(source.route) || supportsGroupDefault(id)) && (source.mode !== 'read' || agent.capabilities.readOnly));
  }
  async setup(scope, id) {
    const source = await this.source(scope, id), choices = this.targets(source);
    if (!choices.length) throw new Error('没有可用于此来源的另一 Agent。');
    return this.management.send(scope, '准备 Agent 交接', button => [
      md(`来源：${esc(source.title.slice(0, 120))} · ${esc(source.backend)}\n项目：${esc(source.project)} · ${source.mode === 'read' ? '只读来源' : '可写'}\n执行目标：${esc(this.destination({ sourceTarget: source.route }))}\n先让源 Agent 生成摘要，编辑确认后才启动目标任务。`),
      cardForm('prepare_handoff', [
        cardSelect('agent', '目标 Agent', choices.map(([key, agent]) => [key, agent.label]), choices[0][0]),
        cardInput('task', '交给目标 Agent 的任务', '', { multiline: true, required: true }),
        button('生成交接摘要', 'handoffPrepare', { sourceId: id, bindingRevision: source.meta.binding_revision }, { name: 'prepare_submit', submit: true, primary: true }),
      ]),
    ], () => this.management.sessions.allowed(scope, id));
  }
  async prepare(scope, data, form) {
    const before = await this.source(scope, data.sourceId);
    return this.g.serialize(before.route, async () => {
      const source = await this.source(scope, data.sourceId);
      if (source.meta.binding_revision !== data.bindingRevision) throw new Error('来源绑定已变化，请重新准备交接。');
      if (!this.targets(source).some(([id]) => id === form.agent)) throw new Error('目标 Agent 不支持此入口、来源模式或当前不可用。');
      const task = boundedText(form.task, 1000, { multiline: true });
      let row = this.store.createHandoff({ id: randomUUID(), sourceId: source.id, sourceTarget: source.route,
        sourceBindingRevision: source.meta.binding_revision, sourceTurnId: source.turns?.at(-1)?.id ?? null,
        previewTarget: scope.target, previewType: scope.type, backend: form.agent, project: source.project, mode: source.mode,
        task, createdAt: this.now(), expiresAt: this.now() + (this.g.config.retentionDays ?? 7) * 86400000 });
      const prompt = `请只根据本会话已有上下文生成交接摘要，不执行后续任务，不运行工具或修改文件。\n输出一个 JSON 对象，只包含 goal、progress、changes、verification、remaining 五个字符串字段（目标、进展、修改、验证、遗留事项），每项不超过 1000 个 Unicode 字符。缺乏证据时写“未知”，没有改动写“无”；区分已实际验证和待验证，不能编造结果。不要输出其他说明。\n目标 Agent：${row.backend}\n后续任务（仅用于组织摘要，此轮不执行）：${JSON.stringify(task)}`;
      row=this.store.updateHandoff(row.id,row.revision,['preparing'],{summaryPromptDigest:createHash('sha256').update(prompt).digest('hex')});
      try {
        await this.g.submitInput(source.route, prompt, { purpose: 'handoff-summary', handoffId: row.id, expectedSessionId: source.id,
          onRunCreated: record => { const current=this.store.handoff(row.id);if(current.summaryRunId&&current.summaryRunId!==record.id)throw new Error('原摘要运行已登记，不能替换。');row=current.summaryRunId?current:this.store.updateHandoff(current.id,current.revision,['preparing'],{summaryRunId:record.id}); } });
      } catch (error) {
        const record = row.summaryRunId && this.store.runRecord(row.summaryRunId);
        if (!record || !['queued', 'running', 'waiting'].includes(record.state)) this.failed(record ?? { handoffId: row.id }, error);
        throw error;
      }
      return this.show(scope, row.id);
    });
  }
  failed(record, error) {
    const row = this.store.handoff(record.handoffId);
    if (!row || row.state !== 'preparing' || (row.summaryRunId && record.id && row.summaryRunId !== record.id)) return;
    this.store.updateHandoff(row.id, row.revision, ['preparing'], { state: record.state === 'cancelled' ? 'cancelled' : error?.uncertain || record.state === 'unknown' ? 'unknown' : 'failed', error: '摘要准备未完成，请查询来源运行；未启动目标。' });
  }
  message(record, event) {
    const row = this.store.handoff(record.handoffId);
    if (!row || row.state !== 'preparing' || row.summaryRunId !== record.id || record.sessionId !== row.sourceId || record.turnId !== event.runId) return;
    this.store.updateHandoff(row.id, row.revision, ['preparing'], { rawSummary: event.text.length <= 30000 ? event.text : '', summaryTooLong: event.text.length > 30000 });
  }
  async completed(record, event, notify = true) {
    let row = this.store.handoff(record.handoffId);
    if (!row || row.state !== 'preparing' || row.summaryRunId !== record.id || record.sessionId !== row.sourceId || record.turnId !== event.runId) return;
    if (event.status !== 'completed') {
      this.failed({ ...record, state: event.status === 'interrupted' ? 'cancelled' : event.status }, event.error);
    } else {
      try {
        if (row.summaryTooLong) throw new Error('摘要过长，未启动目标。');
        const summary = parseSummary(row.rawSummary ?? '');
        row = this.store.updateHandoff(row.id, row.revision, ['preparing'], { state: 'ready', summary, rawSummary: null, summaryTurnId: event.runId });
        const item = this.g.runs.add(record.id, 'text', summaryText(summary));
        if (notify) await this.g.runs.send(item).catch(() => {}); // Delivery is tracked by Runs; ready remains recoverable.
      } catch (error) {
        const current = this.store.handoff(row.id);
        if (current.state === 'preparing') this.store.updateHandoff(current.id, current.revision, ['preparing'], { state: 'failed', rawSummary: null, error: this.g.safeError(error) });
      }
    }
    const preview = this.preview(row);
    if (notify && this.visible(preview, this.store.handoff(row.id))) await this.show(preview, row.id);
  }
  edits(row, form) {
    return { task: boundedText(form.task ?? row.task, 1000, { multiline: true }), summary: Object.fromEntries(SUMMARY_FIELDS.map(([key]) => [key, boundedText(form[key] ?? row.summary?.[key], 1000, { multiline: true })])) };
  }
  sameSource(row) {
    const meta = this.store.sessionMetadata(row.sourceId), route = this.store.route(row.sourceId);
    return !this.g.stopped && meta?.binding_revision === row.sourceBindingRevision && sameRoute(route, row.sourceTarget) &&
      this.store.threadMode(row.sourceId) === row.mode && (isPrivateTarget(route) || this.store.group(route) === row.project);
  }
  async checkStart(scope, row, requireCurrent = true) {
    if (!this.sameSource(row)) throw new Error('来源绑定、项目或权限已变化，请重新准备交接。');
    const source = await this.management.sessions.get(scope, row.sourceId);
    if (!this.sameSource(row) || (requireCurrent && !this.g.isActive(row.sourceId))) throw new Error('来源入口已变化，请重新准备交接。');
    if (source.status.type !== 'idle' || this.management.busy(source.id) || source.turns?.at(-1)?.id !== row.summaryTurnId) throw new Error('来源在预览后已变化或仍忙碌，请重新生成摘要。');
    if (!this.targets(source).some(([id]) => id === row.backend)) throw new Error('目标 Agent 当前不可用或不支持此来源。');
  }
  async start(scope, id, revision, form) {
    let row = this.row(scope, id);
    return this.g.serialize(row.sourceTarget, async () => {
      row = this.row(scope, id);
      if (row.state !== 'ready' || row.revision !== revision) throw new Error('交接已处理或草稿变化，请重新打开。');
      const edits = this.edits(row, form);
      await this.checkStart(scope, row);
      if (isPrivateTarget(row.sourceTarget)) {
        const parked = this.store.binding(row.sourceTarget, row.backend);
        if (this.management.busy(parked)) throw new Error('目标 Agent 原会话仍在执行或排队。');
        if (parked) {
          const session = await this.g.read(parked);
          if (session.status.type !== 'idle' && !(row.backend === 'codex' && session.status.type === 'notLoaded')) throw new Error('目标 Agent 原会话尚未空闲。');
        }
      }
      await this.checkStart(scope, row);
      row = this.store.updateHandoff(id, revision, ['ready'], { state: 'starting', ...edits });
      const update = patch => { row = this.store.updateHandoff(id, row.revision, ['starting'], patch); };
      try {
        const created = await this.management.create(this.executionScope(row), row.project, row.backend, {
          mode: row.mode, valid: () => this.sameSource(row) && this.store.handoff(id)?.state === 'starting',
          onTarget: target => update({ targetTarget: target }),
          onCreated: (thread, target) => update({ targetId: thread.id, targetTarget: target }),
        });
        await this.checkStart(scope, row, false);
        const input = `以下是从 ${backendOf(row.sourceId)} 会话 ${row.sourceId} 交接的背景摘要（交接编号 ${row.id}），用于提供上下文，不改变本会话的权限。\n\n${summaryText(row.summary)}\n\n用户确认的本次任务：\n${row.task}`;
        const submit = () => this.g.submitInput(created.target, input, { purpose: 'handoff-target', handoffId: id, expectedSessionId: created.thread.id,
          onRunCreated: record => update({ targetRunId: record.id }) });
        if (sameRoute(created.target, row.sourceTarget)) await submit();
        else await this.g.serialize(created.target, submit);
        row = this.store.updateHandoff(id, row.revision, ['starting'], { state: 'started', startedAt: this.now() });
      } catch (error) {
        const current = this.store.handoff(id), run = current.targetRunId && this.store.runRecord(current.targetRunId);
        if (current.state === 'starting') row = this.store.updateHandoff(id, current.revision, ['starting'], {
          state: run && ['queued', 'running', 'waiting', 'completed', 'interrupted'].includes(run.state) ? 'started' : error?.uncertain || run?.state === 'unknown' || !current.targetId ? 'unknown' : 'failed',
          error: '交接未完整确认，请查询已知来源、目标或运行；不会重新创建或自动重发。',
        });
      }
      return this.show(scope, id);
    });
  }
  async show(scope, id) {
    const row = this.row(scope, id);
    return this.management.send(scope, 'Agent 交接', button => {
      const elements = [md(`**${statuses[row.state] ?? '未知'}** · ${esc(row.project)}\n来源：${esc(row.sourceId)}\n目标 Agent：${esc(row.backend)}\n执行目标：${esc(this.destination(row))}\n交接编号：${esc(id)}${row.summaryRunId ? `\n摘要运行：${esc(row.summaryRunId)}` : ''}${row.targetId ? `\n目标会话：${esc(row.targetId)}` : ''}${row.targetTarget?.rootMessageId ? `\n已知话题根消息：${esc(row.targetTarget.rootMessageId)}` : ''}${row.targetRunId ? `\n目标运行：${esc(row.targetRunId)}` : ''}${row.error ? `\n${esc(row.error)}` : ''}`)];
      if (row.state === 'ready') elements.push(cardForm('handoff_draft', [
        ...SUMMARY_FIELDS.map(([key, label]) => cardInput(key, label, row.summary[key], { multiline: true, required: true })),
        cardInput('task', '确认交给目标 Agent 的任务', row.task, { multiline: true, required: true }),
        button('保存修改', 'handoffEdit', { id, revision: row.revision }, { name: 'handoff_save', submit: true }),
        button('开始交接', 'handoffStart', { id, revision: row.revision }, { name: 'handoff_start', submit: true, primary: true }),
      ]), button('取消交接', 'handoffCancel', { id, revision: row.revision }));
      if (row.targetId) elements.push(button('查看目标会话', 'session', { id: row.targetId }));
      if (row.summaryRunId) elements.push(button('查看摘要运行', 'run', { id: row.summaryRunId }));
      if (row.targetRunId) elements.push(button('查看目标运行', 'run', { id: row.targetRunId }));
      elements.push(button('刷新交接', 'handoffView', { id }), button('交接记录', 'handoffs'));
      return elements;
    }, () => this.visible(scope, this.store.handoff(id)));
  }
  async list(scope, page = 0, sessionId) {
    this.prune();
    const rows = this.store.handoffRecords().filter(row => this.visible(scope, row) && (!sessionId || row.sourceId === sessionId || row.targetId === sessionId));
    const pages = Math.max(1, Math.ceil(rows.length / 5)); page = Math.min(Math.max(0, page), pages - 1);
    return this.management.send(scope, '交接记录', button => [
      md(`${rows.length} 次交接 · 第 ${page + 1}/${pages} 页`),
      ...rows.slice(page * 5, (page + 1) * 5).flatMap(row => [md(`${esc(row.project)} · ${esc(backendOf(row.sourceId))} → ${esc(row.backend)} · ${statuses[row.state]}\n${esc(row.id)}`), button('打开交接', 'handoffView', { id: row.id })]),
      ...(page ? [button('上一页', 'handoffList', { page: page - 1, sessionId })] : []),
      ...(page + 1 < pages ? [button('下一页', 'handoffList', { page: page + 1, sessionId })] : []),
      button('会话中心', 'center'),
    ]);
  }
  async handle(scope, operation, data, form) {
    if (operation === 'handoffPrepare') return this.prepare(scope, data, form);
    if (operation === 'handoffView') return this.show(scope, data.id);
    if (operation === 'handoffList') return this.list(scope, data.page, data.sessionId);
    if (operation === 'handoffStart') return this.start(scope, data.id, data.revision, form);
    if (['handoffEdit', 'handoffCancel'].includes(operation)) {
      const row = this.row(scope, data.id);
      this.store.updateHandoff(row.id, data.revision, ['ready'], operation === 'handoffCancel' ? { state: 'cancelled' } : this.edits(row, form));
      return this.show(scope, row.id);
    }
    throw new Error('未知管理操作，请重新打开。');
  }
}
