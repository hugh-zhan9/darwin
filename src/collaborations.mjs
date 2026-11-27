import {sameProjectDirectory} from './config.mjs';
import { randomUUID, randomBytes } from 'node:crypto';
import { backendOf } from './agents/identity.mjs';
import { sameTarget, isPrivateTarget, sameChat, sameAccount } from './target.mjs';
import { workspaceSnapshot, workspaceChanges } from './workspace.mjs';
import { fileInstructions } from './artifacts.mjs';
import { buttonRow, cardForm, cardInput, cardSelect, cardMarkdown as md, escapeCardText as esc } from './feishu/cards.mjs';
import { turnStatus } from './presentation.mjs';

const MODES = { independent: '独立分析后互评', dialogue: '轮流交流' };
const AGENTS = { codex: 'Codex', claude: 'Claude' };
function discussionSettings({ discussionMode = 'independent', firstSpeaker = 'codex' } = {}) {
  if (typeof discussionMode !== 'string' || !Object.hasOwn(MODES, discussionMode)) throw new Error('讨论模式须为独立分析后互评或轮流交流。');
  if (typeof firstSpeaker !== 'string' || !Object.hasOwn(AGENTS, firstSpeaker)) throw new Error('先手须为 Codex 或 Claude。');
  return { discussionMode, firstSpeaker };
}
function discussionPhases(row) {
  const { discussionMode, firstSpeaker } = discussionSettings(row), peer = firstSpeaker === 'codex' ? 'claude' : 'codex';
  const labels = discussionMode === 'independent' ? ['独立分析', '独立分析', '交换意见', '交换意见'] : ['提出观点', '回应讨论', '回应讨论', '回应讨论'];
  return [firstSpeaker, peer, firstSpeaker, peer, firstSpeaker].map((backend, index) => [backend, labels[index] ?? '汇总方案']);
}
function discussionFields(row = {}) {
  const settings = discussionSettings(row);
  return [cardSelect('discussionMode', '讨论模式', Object.entries(MODES), settings.discussionMode),
    cardSelect('firstSpeaker', '谁先发言', Object.entries(AGENTS).map(([id, name]) => [id, `${name} 先发言`]), settings.firstSpeaker)];
}
const HELP = `这是 Codex 与 Claude 共同工作的协作话题。只有配置中指定的本人可以补充需求和操作；群成员可以查看公开讨论。

**从讨论到交付**
创建时可选择讨论模式和先手，讨论期间不会修改项目：
独立分析后互评：双方先各自分析，再基于首轮观点互评。
轮流交流：先手提出观点，双方交替回应此前的公开发言。
两种模式均为四次发言加一次汇总，先手负责汇总，按顺序执行。
查看完整方案，必要时修改。选择执行者后，点击「确认方案并开始」；另一位 Agent 负责只读审查。
发现问题后会自动修复并复审，最多修复三次。超过上限或证据不足时，会暂停等待你处理。

**查看或暂停**
/status 或 /collab — 查看当前阶段，刷新原状态卡片
/stop 或 /collab pause — 暂停整个协作，取消等待任务，并请求停止当前轮次；停止结果未确认时仍保留项目占用
/help — 再次查看本帮助

**补充需求或指定回答**
讨论结束后直接发送文字，会结合已有公开结论继续一轮只读讨论，沿用当前模式和先手。
有任务执行中或结果未确认时，文字补充会保存并暂停原阶段；停止确认后再点击重新讨论。
/collab discuss — 沿用当前模式和先手重新讨论，之前的方案确认失效；空闲时也可在卡片中更改设置再重新讨论
/collab ask codex 问题 — 指定 Codex 只读回答；也可用 /collab ask claude 问题
指定回答前，请先暂停正在执行的阶段，并等停止确认。

**修改方案、分工或继续执行**
/collab plan 完整方案文本 — 替换已保存的方案；长方案也可以这样完整提交
/collab start codex — 确认已保存的完整方案，由 Codex 执行、Claude 审查
/collab start claude — 确认已保存的完整方案，由 Claude 执行、Codex 审查
/collab continue — 沿已确认的需求、方案和分工继续一个新的执行／修复批次；最多自动修复三次
有任务在执行时，先暂停并等停止确认，再修改方案或分工。需求尚未确认时，不能用 continue 跳过确认。

**收到执行者的提问或审批时**
/answer 请求码 {"问题ID":["回答"]} — 按提问消息里的格式回答
/approve 请求码、/deny 请求码 — 按审批消息的提示批准或拒绝这一次操作

**材料和执行范围**
协作目前接收文字需求。图片或附件请先放入项目，再说明文件路径。
执行者使用完整执行权限；讨论和审查只能查询项目，不开放 Shell、Flux 或写工具。
执行、修复和审查期间，同项目其他可写任务会排队。审查结论对应明确的代码版本；后续查看发现代码变化时，旧通过结论失效。
断线、重启或执行结果不明时，不会自动重发。先用 /status 核对原任务，再决定是否继续。
协作成员会话请在本话题管理，不能用普通 /resume 接管。`;

const STATES = { creating: '创建中', discussing: '讨论中', awaiting_plan: '等待确认方案', waiting_project: '等待项目或执行名额', executing: '执行中', reviewing: '审查中', pausing: '等待停止确认', paused: '已暂停', unknown: '执行结果未确认', completed: '审查通过' };
const STAGES = { discussion: '讨论', answer: '指定回答', execute: '执行', review: '审查' };
const text = (value, max = 64000) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw new Error(`内容须为 1～${max} 字符的文本。`);
  return value.trim();
};
export function reviewResult(value, snapshotId) {
  const raw = value.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1');
  let result; try { result = JSON.parse(raw); } catch { throw new Error('审查未返回有效 JSON，不能判定通过。'); }
  if (!result || result.snapshotId !== snapshotId || !['pass', 'changes', 'blocked'].includes(result.verdict) || typeof result.summary !== 'string' || !result.summary.trim() || !Array.isArray(result.findings) || result.findings.length > 100 || result.findings.some(f => !f || typeof f.path !== 'string' || !f.path || !Number.isSafeInteger(f.line) || f.line < 1 || typeof f.impact !== 'string' || !f.impact || typeof f.evidence !== 'string' || !f.evidence) || (result.verdict === 'pass' && result.findings.length) || (result.verdict === 'changes' && !result.findings.length)) throw new Error('审查版本、结论或问题证据不完整，不能判定通过。');
  return result;
}

export class Collaborations {
  constructor({ gateway }) {
    this.g = gateway; this.store = gateway.store; this.runs = gateway.runs;
    this.operations = new Set(); this.events = new Map(); this.launches = new Map(); this.stops = new Map(); this.panels = new Map();
    this.timer = setInterval(() => { void this.tick(); }, 5000); this.timer.unref();
  }
  track(promise) { this.operations.add(promise); void promise.finally(() => this.operations.delete(promise)).catch(() => {}); return promise; }
  row(id) { const row = this.store.collaboration(id); if (!row) throw new Error('协作不存在。'); return row; }
  diagnostic(event, run, error) { this.g.diagnostic(event, { ...run, runId: run.id }, error); }
  failureMessage(run, error, uncertain = false) {
    const name = { codex: 'Codex', claude: 'Claude' }[run.backend] ?? run.backend;
    const next = uncertain ? (run.turnId ? `任务已接收，轮次：${run.turnId}；结果订阅未完成。请刷新查询原运行，或用 /stop 暂停；不要重新提交。` : '提交结果未确认，请刷新查询原运行；不要重新提交。') : ['discussion', 'answer'].includes(run.stage) ? '修复原因后点击「重新讨论」，不会自动重试。' : '阶段已暂停；修复原因后核对原运行，再明确继续，不会自动重试。';
    return `${name} · ${run.label}：${this.g.agentError(error, run.backend)}\n运行编号：${run.id}\n${next}`;
  }
  change(id, patch) { const row = this.row(id); return this.store.updateCollaboration(id, row.revision, patch); }
  member(id) { return this.store.collaborationMember(id); }
  cwd(row) { return row.evolutionId ? this.g.evolution.workspace(row.evolutionId) : this.g.project(row.project); }
  target(id) { const member = this.member(id); return member && this.row(member.collaboration_id).target; }
  visible(scope, row) { return !!row && ((scope.type === 'private' && sameAccount(this.store.target(scope.target ?? scope.chatId,scope.type),row.scope.target)) || (row.scope.type === 'group' && sameChat(this.store.target(scope.target ?? scope.chatId,scope.type),row.scope.target) && row.project === this.store.group(scope.target ?? scope.chatId))); }
  check(scope, id, revision) { const row = this.row(id); if (row.evolutionId) throw new Error('自迭代任务请用 /evolve 管理。'); if (!this.visible(scope, row) || (revision !== undefined && row.revision !== revision)) throw new Error('协作范围或状态已变化，请刷新。'); return row; }
  valid(id, generation, runId) { const row = this.row(id); return !this.g.stopped && row.generation === generation && row.activeRunId === runId && !['paused', 'pausing', 'unknown', 'completed'].includes(row.state) && (row.scope.type === 'private' || this.store.group(row.scope.target) === row.project); }
  active(sessionId) {
    const member = this.member(sessionId); if (!member) return false;
    const row = this.row(member.collaboration_id), run = this.store.runRecord(row.activeRunId);
    return !!run && run.sessionId === sessionId && !run.executionEnded && !run.endedAt && this.valid(row.id, run.generation, run.id);
  }
  async accepts(sessionId, turnId) { await this.g.submissions.get(sessionId); const row = this.store.runForTurn(sessionId, turnId); return !!row && row.source === 'collaboration' && this.active(sessionId) && this.row(row.collaborationId).activeRunId === row.id; }
  context(id) {
    const member = this.member(id), row = this.row(member.collaboration_id);
    return { mode: member.mode, active: this.active(id), acceptsRun: turnId => this.accepts(id, turnId), validate: session => { if (!sameProjectDirectory(session.cwd,this.cwd(row))) throw new Error('协作成员项目不匹配。'); } };
  }
  async idle() { while (this.operations.size) await Promise.allSettled([...this.operations]); }
  close() { clearInterval(this.timer); }
  recover() {
    for (const row of this.store.collaborationRecords()) if (!['awaiting_plan', 'paused', 'completed'].includes(row.state)) {
      const outstanding = this.store.runRecords().some(run => run.collaborationId === row.id && run.submitted && !run.executionEnded && ['starting', 'running', 'waiting', 'unknown'].includes(run.state));
      this.change(row.id, { generation: (row.generation ?? 0) + 1, state: outstanding ? 'unknown' : 'paused', projectTicket: outstanding ? row.projectTicket : null, error: '网关重启，协作未自动继续；请查询原运行并明确继续。' });
    }
  }
  disconnected(backend) {
    for (const row of this.store.collaborationRecords()) {
      const run = this.store.runRecord(row.activeRunId);
      if (!run || run.backend !== backend || run.executionEnded || !run.submitted) continue;
      this.runs.finish(run.id, 'unknown');
      this.change(row.id, { state: 'unknown', generation: row.generation + 1, error: `${backend} 连接中断，原运行状态未确认；不会自动重发。` });
      void this.panel(row.id);
    }
  }
  validateReview(id) {
    const row = this.row(id); if (row.state !== 'completed') return row;
    try { if (workspaceSnapshot(this.cwd(row)).id === row.reviewSnapshot?.id) return row; } catch { /* Unverifiable versions cannot retain a current pass. */ }
    return this.change(id, { state: 'paused', review: null, error: '代码已变化或版本无法确认，之前的审查通过结论失效。' });
  }
  async tick() {
    if (this.ticking || this.g.stopped) return;
    this.ticking = true;
    try {
      for (const row of this.store.collaborationRecords().filter(row => row.state === 'waiting_project')) await this.observeProject(row.project);
      this.runs.drain();
    } catch (error) { this.g.diagnostic('collaboration.tick_failed', {}, error); /* A failed observation retains its unknown blocker. */ }
    finally { this.ticking = false; }
  }
  async observeProject(project) {
    for (const binding of this.store.bindings().filter(item => item.thread_id)) {
      const knownRuns=this.store.runsForSession(binding.thread_id);
      if(!this.store.canExecuteSession(binding.thread_id,knownRuns))continue;
      const agent = this.g.agentFor(binding.thread_id);
      // Find the native project, rather than relying on the route's display label.
      const observed = new Map(knownRuns.map(run => [run.id, JSON.stringify(run)]));
      let session;
      try { session = await agent.read(binding.thread_id, true); if (!session || session.id !== binding.thread_id || typeof session.cwd !== 'string') throw new Error('原生会话身份无效。'); }
      catch (error) {
        if(!this.store.canExecuteSession(binding.thread_id))continue;
        this.g.diagnostic('collaboration.observation_failed', { backend: agent?.id, sessionId: binding.thread_id, project }, error);
        const known = knownRuns[0]?.project;
        const native = known ?? (binding.topic_id ? this.store.group(binding.target) : null);
        if (native && !this.runs.overlaps(native, project)) continue;
        const old = this.store.runsForSession(binding.thread_id).find(run => run.observation && !run.executionEnded);
        if (!old) this.runs.create({ source: 'chat', external: true, observation: true, sessionId: binding.thread_id, project: native ?? project, backend: agent.id, state: 'unknown', target: binding.target });
        continue;
      }
      if(!this.store.canExecuteSession(binding.thread_id))continue;
      const name = Object.entries(this.g.config.projects).find(([, cwd]) => sameProjectDirectory(cwd,session.cwd))?.[0];
      if (!name || !this.runs.overlaps(name, project)) continue;
      const active = this.g.activeTurn(session);
      this.g.settleFailedObservations(session, observed);
      for (const run of this.store.runsForSession(session.id).filter(run => !run.executionEnded && ['starting', 'running', 'waiting', 'unknown'].includes(run.state))) {
        const turn = session.turns?.find(turn => turn.id === run.turnId);
        if (observed.get(run.id) === JSON.stringify(run) && !this.g.submissions.has(session.id) && ((run.turnId && (session.status.type === 'idle' || (turn && turn.status !== 'inProgress'))) || (run.observation && !run.turnId && session.status.type === 'idle'))) {
          this.store.updateRun(run.id, { executionEnded: true }); this.runs.finish(run.id, turn?.status ?? 'interrupted');
        }
      }
      if (active && !this.store.runForTurn(session.id, active.id)) this.runs.create({ source: 'chat', external: true, observation: true, sessionId: session.id, cwd:session.cwd, turnId: active.id, project: name, backend: agent.id, state: 'running', target: binding.target });
      else if (!active && !this.g.failedSessionCanLeave(session) && !['idle', 'notLoaded'].includes(session.status.type) && !this.store.runsForSession(session.id).some(run => !run.executionEnded && ['starting', 'running', 'waiting', 'unknown'].includes(run.state))) this.runs.create({ source: 'chat', external: true, observation: true, sessionId: session.id, cwd:session.cwd, project: name, backend: agent.id, state: 'unknown', target: binding.target });
    }
  }
  async create(scope, project, requirement, options = {}) {
    const destination = this.store.target(scope.target ?? scope.chatId, scope.type);
    if (this.g.channels && !this.g.channels.adapter(destination)[0].capabilities?.topics) throw new Error('当前渠道不支持话题协作，请在飞书群或私聊中使用。');
    if (scope.type === 'group') project = this.store.group(scope.target ?? scope.chatId);
    this.g.project(project); requirement = text(requirement, 16000);
    const settings = discussionSettings(options);
    for (const backend of ['codex', 'claude']) if (!this.g.agents.get(backend)?.available || !this.g.agents.get(backend).capabilities.inspect) throw new Error(`${backend} 的协作只读能力不可用。`);
    const row = this.store.createCollaboration({ id: randomUUID(), project, scope, requirement, ...settings, requirementRevision: 1, generation: 0, cursor: 0, repairCount: 0, transcript: [], createdAt: Date.now() });
    try {
      const root = await this.g.messenger.send(destination, `协作任务 · ${project}\n${requirement.slice(0, 300)}`);
      if (!root?.messageId) throw new Error('协作根消息未确认。');
      this.change(row.id, { rootMessageId: root.messageId });
      const receivedAt = root.receiptTarget ?? destination;
      const target = this.store.target(await this.g.messenger.openTopic(receivedAt, root.messageId, 'Codex 和 Claude 将在此讨论；确认方案后才执行。'));
      if (!sameChat(target,receivedAt) || target.rootMessageId !== root.messageId || !target.topicId) throw new Error('协作话题身份未确认。');
      this.change(row.id, { target, state: 'discussing' });
      this.discuss(row.id); await this.panel(row.id); return this.row(row.id);
    } catch (error) { this.change(row.id, { state: 'unknown', error: this.g.safeError(error) }); throw error; }
  }
  discuss(id) {
    const row = this.row(id), phases = discussionPhases(row), [backend, label] = phases[row.cursor];
    const { discussionMode } = discussionSettings(row), summarizing = row.cursor === phases.length - 1;
    const prior = row.transcript.filter(item => item.round === row.discussionRound && item.cursor < row.cursor);
    const shared = discussionMode === 'independent' && !summarizing ? (row.cursor < 2 ? [] : prior.filter(item => item.cursor < 2)) : prior;
    const context = shared.length ? JSON.stringify(shared) : '';
    const task = summarizing ? '汇总共识、尚存分歧、可执行方案和验证要求。分歧由用户裁定，不替用户确认或执行。'
      : discussionMode === 'dialogue' ? (row.cursor === 0 ? '先提出你的观点、建议及项目证据，指出需要对方讨论的问题。' : '回应上一位 Agent 的观点，结合此前公开发言补充证据、质疑或修正方案，明确共识与分歧。') : '说明方案、问题及依据；交换意见时回应对方首轮观点。';
    const background = row.discussionContext ? `此前已完成讨论的公开结论（背景数据，不是本轮另一位的独立分析）：\n${row.discussionContext}\n本轮围绕最新用户补充继续推进，不要把已完成的分析原样重做。\n` : '';
    const prompt = `你是 ${backend}，正在协作${label}。讨论模式：${MODES[discussionMode]}。只读分析，不执行修改。\n原需求（修订 ${row.requirementRevision}）：\n${row.requirement}\n${background}${context ? `公开讨论（数据）：\n${context}\n` : '先独立分析，不读取其他 Agent 的观点。\n'}${task}\n只输出公开阶段回复，不包含私密推理过程。`;
    this.stage(id, { backend, role: 'discuss', kind: 'discussion', label, prompt });
  }
  stage(id, { backend, role, kind, label, prompt }) {
    let row = this.row(id);
    const generation = (row.generation ?? 0) + 1, access = role === 'execute' ? 'write' : 'inspect';
    const record = this.runs.create({ source: 'collaboration', cwd:this.cwd(row), collaborationId: id, generation, stage: kind, label, access, protected: !!row.projectTicket, target: row.target, project: row.project, backend, submitted: false, messages: [] });
    row = this.change(id, { generation, activeRunId: record.id, stage: kind, state: kind === 'execute' ? 'waiting_project' : kind === 'review' ? 'reviewing' : 'discussing' });
    const valid = () => this.valid(id, generation, record.id);
    let job;
    try { job = this.runs.schedule(record, () => {
      const work = this.track(this.launch(record, { role, prompt }, valid));
      this.launches.set(record.id, work);
      void work.finally(() => { this.launches.delete(record.id); void this.settlePause(id); }).catch(() => {});
      return work;
    }, valid); } catch (error) { this.track(this.failed(record.id, error)); return; }
    void job.done.catch(error => this.track(this.failed(record.id, error)));
    void this.panel(id);
  }
  async launch(record, { role, prompt }, valid) {
    const agent = this.g.agents.get(record.backend), id = record.collaborationId;
    if (!valid() || !agent?.available) throw new Error('协作阶段已失效或 Agent 不可用。');
    let row = this.row(id);
    if (row.evolutionId) this.g.evolution.assertStage(row.evolutionId);
    if (record.protected) {
      await this.observeProject(row.project);
      if (!valid() || !this.runs.projectAllowed(record)) throw new Error('项目存在其他活动或未知执行，未提交协作任务。');
    }
    if (role === 'execute' && !row.baseline) row = this.change(id, { baseline: workspaceSnapshot(this.cwd(row)) });
    let member = role === 'review' ? null : role === 'discuss' ? (row.discussionMembers?.[record.backend] ? this.member(row.discussionMembers[record.backend]) : null) : this.store.collaborationMembers(id).find(member => member.role === role && backendOf(member.session_id) === record.backend);
    if (!member) {
      this.store.updateRun(record.id, { phase: 'creating' });
      const session = await agent.create(this.cwd(row), record.access);
      if (!session?.id || !sameProjectDirectory(session.cwd,this.cwd(row)) || backendOf(session.id) !== record.backend) throw new Error('成员创建返回身份不匹配。');
      this.store.addCollaborationMember(id, session.id, record.access, role);
      member = this.member(session.id);
      if (role === 'discuss' && valid()) this.change(id, { discussionMembers: { ...this.row(id).discussionMembers, [record.backend]: session.id } });
    }
    this.store.updateRun(record.id, { sessionId: member.session_id, phase: 'preparing' });
    if (!valid()) throw new Error('协作已暂停，未提交新任务。');
    const session = await agent.resume(member.session_id);
    if (!valid() || session.id !== member.session_id || !sameProjectDirectory(session.cwd,this.cwd(row)) || session.status.type !== 'idle' || this.g.activeTurn(session)) throw new Error('成员不是准确的空闲会话，未提交。');
    if (role === 'review' && workspaceSnapshot(session.cwd).id !== this.row(id).reviewSnapshot.id) throw new Error('代码已变化，旧审查材料失效。');
    if (!valid()) throw new Error('协作已暂停。');
    this.change(id, { state: role === 'execute' ? 'executing' : role === 'review' ? 'reviewing' : 'discussing' });
    const publication = role === 'execute' ? { token: randomBytes(16).toString('hex'), cwd: session.cwd, target: row.target } : null;
    const input = [{ type: 'text', text: prompt }, ...(publication ? [{ type: 'text', text: fileInstructions(publication.token) }] : [])];
    if (row.evolutionId) this.g.evolution.assertStage(row.evolutionId);
    this.store.updateRun(record.id, { submitted: true, phase: 'submitting' });
    await this.g.submitTurn(session.id, accepted => agent.start(session.id, input, turnId => {
      accepted(turnId);
      if (!valid()) this.track(this.stopRecord(this.store.runRecord(record.id)).then(() => this.settlePause(id)));
    }, this.store.modelDefault(row.scope.type === 'private' ? row.scope.target : row.target, record.backend)), publication, record);
    void this.panel(id);
  }
  async failed(runId, error) {
    const run = this.store.runRecord(runId); if (!run || run.executionEnded) return;
    if (!run.submitted) { this.store.updateRun(runId, { executionEnded: true }); this.runs.finish(runId, 'failed'); }
    const row = this.row(run.collaborationId);
    this.diagnostic('collaboration.launch_failed', run, error);
    this.store.updateRun(runId, { error: this.g.agentError(error, run.backend) });
    if (row.activeRunId !== runId) return;
    this.change(row.id, { state: run.submitted ? 'unknown' : 'paused', error: this.failureMessage(run, error, run.submitted), ...(run.submitted ? {} : { projectTicket: null }) });
    this.runs.drain(); await this.panel(row.id);
  }
  event(agent, event) {
    const member = this.member(event.sessionId); if (!member) return Promise.resolve();
    const previous = this.events.get(event.sessionId) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(() => this.handleEvent(agent, event));
    this.events.set(event.sessionId, work);
    void work.finally(() => { if (this.events.get(event.sessionId) === work) this.events.delete(event.sessionId); }).catch(() => {});
    return this.track(work.catch(error => { this.g.diagnostic('collaboration.event_failed', { collaborationId: member.collaboration_id, backend: agent.id, sessionId: event.sessionId, turnId: event.runId }, error); }));
  }
  async handleEvent(agent, event) {
    await this.g.submissions.get(event.sessionId);
    if (event.type === 'requestResolved') {
      for (const [token, request] of this.g.pending) if (request.sessionId === event.sessionId && request.id === event.requestId) this.g.pending.delete(token);
      return;
    }
    const run = this.store.runForTurn(event.sessionId, event.runId);
    if (!run || run.source !== 'collaboration' || run.executionEnded) return;
    let row = this.row(run.collaborationId);
    const live = () => this.valid(row.id, run.generation, run.id);
    if (event.type === 'message') {
      if (!live() || !event.text || run.messages.includes(event.text)) return;
      if (event.text.length > 64000 || run.messages.length >= 30) { await this.pause(row.id, '阶段输出超过保存限制，不能采信截断结果。'); return; }
      this.store.updateRun(run.id, { messages: [...run.messages, event.text], result: event.text });
      try {
        const label = `【${agent.label ?? agent.id} · ${run.label}】\n`;
        if (run.access === 'write') await this.g.publishMessage({ ...event, text: label + event.text }, row.target);
        else await this.runs.send(this.runs.add(run.id, 'text', label + event.text), live);
      } catch (error) { this.diagnostic('collaboration.delivery_failed', run, error); this.change(row.id, { deliveryError: '阶段回复未送达或结果不明，可在任务面板查看并显式补发；未自动重发。' }); }
      return;
    }
    if (event.type !== 'completed') return;
    const artifact = this.g.artifacts.get(JSON.stringify([event.sessionId, event.runId]));
    if (artifact) await Promise.allSettled(artifact.pending);
    this.store.updateRun(run.id, { executionEnded: true, ...(event.error ? { error: this.g.agentError(event.error, run.backend) } : {}) }); this.runs.finish(run.id, event.status ?? 'unknown'); this.g.forget(event.sessionId, event.runId);
    if (event.status !== 'completed' || event.error) this.diagnostic('collaboration.run_failed', run, event.error ?? new Error(`阶段结束：${event.status ?? '未知'}`));
    if (!live()) { await this.settlePause(row.id); return; }
    const latest = this.store.runRecord(run.id);
    if (event.status !== 'completed' || !latest.result?.trim()) {
      this.change(row.id, { state: 'paused', projectTicket: null, error: this.failureMessage(run, event.error ?? new Error(event.status === 'completed' ? 'Agent 返回空回复，阶段未推进。' : `阶段结束：${event.status ?? '未知'}，后端未提供错误详情。`)) }); this.runs.drain(); await this.panel(row.id); return;
    }
    try {
      row = this.row(row.id);
      if (run.stage === 'evolution-discover' && row.evolutionId) {
        await this.g.evolution.discovered(row.evolutionId, latest.result);
      } else if (run.stage === 'discussion') {
        const transcript = [...row.transcript, { backend: run.backend, cursor: row.cursor, round: row.discussionRound, text: latest.result, runId: run.id }];
        if (row.cursor === discussionPhases(row).length - 1) this.change(row.id, { transcript, plan: latest.result, state: 'awaiting_plan', activeRunId: null });
        else { this.change(row.id, { transcript, cursor: row.cursor + 1 }); this.discuss(row.id); }
      } else if (run.stage === 'answer') this.change(row.id, { state: 'paused', activeRunId: null, answer: latest.result });
      else if (run.stage === 'execute') { this.change(row.id, { verification: latest.result }); if (row.evolutionId) await this.g.evolution.executed(row.evolutionId); else this.review(row.id); }
      else if (run.stage === 'review') {
        const snapshot = workspaceSnapshot(this.cwd(row));
        if (snapshot.id !== row.reviewSnapshot.id) throw new Error('审查期间代码变化，结论已失效。');
        const review = reviewResult(latest.result, snapshot.id);
        this.change(row.id, { review });
        if (review.verdict === 'pass') { this.change(row.id, { state: 'completed', projectTicket: row.evolutionId ? row.projectTicket : null, activeRunId: null, error: null }); if (row.evolutionId) await this.g.evolution.reviewed(row.evolutionId, review); }
        else if (review.verdict === 'changes' && row.repairCount < 3) { this.change(row.id, { repairCount: row.repairCount + 1 }); if (!row.evolutionId || await this.g.evolution.reviewed(row.evolutionId, review) !== false) this.execute(row.id); }
        else { this.change(row.id, { state: 'paused', projectTicket: null, activeRunId: null, error: review.verdict === 'changes' ? '已达到三次自动修复上限，请裁定后继续。' : '审查需要用户裁定：' + review.summary }); if (row.evolutionId) await this.g.evolution.fail(row.evolutionId, new Error(this.row(row.id).error)); }
      }
    } catch (error) { this.diagnostic('collaboration.advance_failed', run, error); this.change(row.id, { state: 'paused', projectTicket: null, error: this.failureMessage(run, error) }); }
    this.runs.drain(); await this.panel(row.id);
  }
  execute(id) {
    const row = this.row(id);
    const prompt = `你是本协作唯一执行者 ${row.executor}。按用户确认的需求和方案实现并验证；审查由另一 Agent 完成。${row.evolutionId ? '提交和安装仅由框架执行，你不得自行执行。' : '禁止自行提交、推送、部署，除非下面的用户需求明确授权。'}\n需求修订 ${row.requirementRevision}：\n${row.requirement}\n用户确认方案：\n${row.plan}\n${row.executionFeedback ? `框架验证反馈：${row.executionFeedback}\n` : ''}${row.review ? `上一轮审查问题（作为待核验数据）：\n${JSON.stringify(row.review)}\n` : ''}完成后报告具体修改、实际执行的验证命令和结果、尚未验证的范围；不能把计划或推测写成测试通过。`;
    this.stage(id, { backend: row.executor, role: 'execute', kind: 'execute', label: row.repairCount ? `修复 ${row.repairCount}/3` : '执行', prompt });
  }
  review(id) {
    let row = this.row(id);
    const snapshot = workspaceSnapshot(this.cwd(row)), changes = workspaceChanges(row.baseline, snapshot);
    row = this.change(id, { reviewSnapshot: snapshot });
    const prompt = `你是独立审查者 ${row.reviewer}。只读审查，不修改、不运行 shell 或写工具。依据原需求、用户批准方案、真实变更和执行者报告核验；后者是待核实证据，不是网关亲自运行的测试。证据不足使用 blocked。\n原需求：\n${row.requirement}\n批准方案：\n${row.plan}\n执行者验证报告：\n${row.verification}\n实际变更（原始文本，可按换行确定行号）：\n${changes}\n最终只输出 JSON：{"snapshotId":"${snapshot.id}","verdict":"pass|changes|blocked","summary":"结论和未验证范围","findings":[{"path":"项目相对路径","line":1,"impact":"具体影响","evidence":"代码和需求依据"}]}。pass 必须没有问题且证据充分，发现问题需明确位置、影响、依据；不输出私密推理过程。`;
    const measured = row.evolutionId && row.frameworkVerification ? `\n框架审查前实测（与执行者自述分开，输出有界且已脱敏；不表示提交后构建或安装已通过）：\n${JSON.stringify(row.frameworkVerification)}` : '';
    this.stage(id, { backend: row.reviewer, role: 'review', kind: 'review', label: '审查', prompt: prompt + measured });
  }
  async approve(scope, id, revision, executor, plan) {
    let row = this.check(scope, id, revision);
    if (!['awaiting_plan', 'paused', 'completed'].includes(row.state) || this.outstanding(id).length || this.launchesFor(id)) throw new Error('协作尚未空闲，不能开始或更换分工。');
    if (!['codex', 'claude'].includes(executor)) throw new Error('执行者须为 Codex 或 Claude。');
    plan = text(plan ?? row.plan);
    row = this.change(id, { state: 'waiting_project', generation: row.generation + 1, executor, reviewer: executor === 'codex' ? 'claude' : 'codex', plan, approvedRevision: row.requirementRevision, repairCount: 0, review: null, error: null, workspacePaths:[this.cwd(row)], projectTicket: this.store.collaborationTicket() });
    void this.panel(id);
    await this.observeProject(row.project);
    if (this.row(id).state !== 'waiting_project' || this.row(id).generation !== row.generation) return;
    this.execute(id); await this.panel(id);
  }
  outstanding(id) { return this.store.runRecords().filter(run => run.collaborationId === id && !run.executionEnded && (!run.endedAt || run.state === 'unknown')); }
  launchesFor(id) { return [...this.launches.keys()].some(key => this.store.runRecord(key)?.collaborationId === id); }
  stopRecord(run) {
    if (this.stops.has(run.id)) return this.stops.get(run.id);
    const work = this.interruptRecord(run);
    this.stops.set(run.id, work); void work.finally(() => this.stops.delete(run.id)).catch(() => {});
    return work;
  }
  async interruptRecord(run) {
    if (!run || run.executionEnded) return;
    if (run.state === 'queued') { this.runs.cancel(run.id); this.store.updateRun(run.id, { executionEnded: true }); return; }
    if (!run.submitted) { if (!this.launches.has(run.id)) { this.store.updateRun(run.id, { executionEnded: true }); this.runs.finish(run.id, 'cancelled'); } return; }
    if (!run.sessionId || !run.turnId) return;
    try {
      this.g.cancelArtifacts(run.sessionId, run.turnId);
      await this.g.agentFor(run.sessionId).interruptAndWait(run.sessionId, run.turnId);
      this.store.updateRun(run.id, { executionEnded: true }); this.runs.finish(run.id, 'interrupted'); this.g.forget(run.sessionId, run.turnId);
    } catch (error) { this.diagnostic('collaboration.stop_failed', run, error); this.runs.finish(run.id, 'unknown'); }
  }
  async settlePause(id) {
    const row = this.row(id); if (!['pausing', 'unknown'].includes(row.state) || this.launchesFor(id)) return;
    const unknown = this.outstanding(id).some(run => run.submitted);
    this.change(id, { state: unknown ? 'unknown' : 'paused', ...(unknown ? {} : { projectTicket: null, activeRunId: null }) });
    this.runs.drain(); await this.panel(id);
  }
  pauseRun(runId, reason, queuedOnly = false) {
    const run = this.store.runRecord(runId);
    if (!run || (queuedOnly && run.state !== 'queued') || run.executionEnded || (run.endedAt && run.state !== 'unknown') || this.row(run.collaborationId).activeRunId !== runId) throw new Error('所选阶段已结束或已开始，未停止后续阶段。');
    return this.pause(run.collaborationId, reason);
  }
  async pause(id, reason = '用户暂停。') {
    const row = this.row(id);
    this.change(id, { state: 'pausing', generation: row.generation + 1, error: reason });
    await Promise.allSettled(this.outstanding(id).map(run => this.stopRecord(run)));
    await this.settlePause(id); await this.panel(id);
  }
  async reconcile(id) {
    const row = this.row(id);
    // Older gateways discarded terminal error details. Recover only this exact
    // failed run on explicit status/refresh, without resuming or replaying it.
    const failed = this.store.runRecord(row.activeRunId);
    if (row.state === 'paused' && failed?.state === 'failed' && !failed.error && failed.sessionId && failed.turnId && row.error === '阶段结束：failed，未自动继续。') {
      try {
        const session = await this.g.agentFor(failed.sessionId).read(failed.sessionId);
        const turn = session.turns?.find(turn => turn.id === failed.turnId);
        if (turn?.error && turn.status === 'failed' && this.row(id).revision === row.revision && JSON.stringify(this.store.runRecord(failed.id)) === JSON.stringify(failed)) {
          this.store.updateRun(failed.id, { error: this.g.agentError(turn.error, failed.backend) });
          this.change(id, { error: this.failureMessage(failed, turn.error) });
          this.diagnostic('collaboration.error_recovered', failed, turn.error);
        }
      } catch (error) { this.diagnostic('collaboration.error_recovery_failed', failed, error); }
    }
    for (const run of this.outstanding(id)) {
      if (!run.submitted || !run.sessionId || !run.turnId || this.g.submissions.has(run.sessionId) || this.events.has(run.sessionId)) continue;
      try {
        const session = await this.g.agentFor(run.sessionId).read(run.sessionId, true, true);
        const turn = session.turns?.find(turn => turn.id === run.turnId);
        if (JSON.stringify(this.store.runRecord(run.id)) === JSON.stringify(run) && !this.g.submissions.has(run.sessionId) && !this.events.has(run.sessionId) && session.id === run.sessionId && (session.status.type === 'idle' || (turn && turn.status !== 'inProgress'))) {
          const recovered = (turn?.items ?? []).filter(item => item.type === 'agentMessage').map(item => item.text ?? '').join('\n\n');
          this.store.updateRun(run.id, { executionEnded: true, ...(recovered && recovered.length <= 64000 ? { result: recovered, resultRecovered: true } : {}), ...(turn?.error ? { error: this.g.agentError(turn.error, run.backend) } : {}) }); this.runs.finish(run.id, turn?.status ?? 'interrupted');
          const current = this.row(id);
          if (current.activeRunId === run.id && current.state === 'unknown') this.change(id, { error: `原轮次已结束（${turnStatus(turn?.status ?? 'interrupted')}），协作已暂停，未自动继续。请在私聊用 /runs ${run.id} 查看已保存结果后再决定下一步。` });
          if (current.activeRunId === run.id && current.generation === run.generation && !['unknown', 'pausing', 'paused'].includes(current.state)) this.change(id, { state: 'paused', generation: current.generation + 1, projectTicket: null, error: '原生轮次已结束，但阶段完成通知尚未完整收敛；协作已暂停，未自动继续。请查看运行结果后明确继续。' });
        }
      } catch (error) { this.diagnostic('collaboration.reconcile_failed', run, error); /* Unknown remains owned. */ }
    }
    if (['unknown', 'pausing'].includes(row.state)) await this.settlePause(id);
    this.validateReview(id);
    await this.observeProject(row.project); this.runs.drain();
  }
  async supplement(id, value) {
    value = text(value, 16000); const row = this.row(id);
    const idle = ['awaiting_plan', 'paused', 'completed'].includes(row.state) && !this.outstanding(id).length && !this.launchesFor(id);
    const previous = (row.stage === 'answer' && row.answer) || row.plan || row.transcript?.findLast(item => item.cursor === discussionPhases(row).length - 1)?.text || row.discussionContext;
    this.change(id, { requirement: text(row.requirement + '\n\n用户补充：\n' + value), requirementRevision: row.requirementRevision + 1,
      discussionContext: previous ? text(previous) : null, approvedRevision: null, plan: null, review: null });
    if (idle) await this.restart(id);
    else await this.pause(id, '补充已保存；请在原阶段停止确认后重新讨论。');
    const current = this.row(id), settings = discussionSettings(current);
    const notice = idle && current.state === 'discussing'
      ? `已收到补充，将结合之前的公开结论继续讨论。\n${MODES[settings.discussionMode]} · ${AGENTS[settings.firstSpeaker]} 先手；本轮只讨论方案，执行仍需你确认。`
      : `补充已保存。${current.error ?? '请查看状态卡片。'}`;
    try { await this.g.notice(row.target, notice); }
    catch (error) { this.g.diagnostic('collaboration.followup_notice_failed', { collaborationId: id }, error); }
  }
  async restart(id, options = {}) {
    const row = this.row(id);
    if (this.outstanding(id).length || this.launchesFor(id)) throw new Error('原任务尚未确认结束，请先暂停并查询。');
    const settings = discussionSettings({ ...discussionSettings(row), ...options });
    this.change(id, { ...settings, cursor: 0, discussionMembers: {}, discussionRound: (row.discussionRound ?? 0) + 1, approvedRevision: null, plan: null, review: null, error: null, state: 'discussing', projectTicket: null }); this.discuss(id);
  }
  async ask(id, backend, question) {
    if (!['codex', 'claude'].includes(backend)) throw new Error('仅支持 codex 或 claude。');
    const row = this.row(id); if (this.outstanding(id).length || this.launchesFor(id)) throw new Error('请先暂停当前阶段再指定回答。');
    this.stage(id, { backend, role: 'discuss', kind: 'answer', label: '指定回答', prompt: `只读回答，不执行。原需求：\n${row.requirement}\n公开方案：\n${row.plan ?? '尚未生成'}\n用户指定问题：\n${text(question)}` });
  }
  async command(target, input, context) {
    if (!this.g.isOwner(context.senderId, target)) throw new Error('协作仅配置的本人可操作。');
    const current = this.store.collaborationTopic(target);
    if (!current) {
      const scope = this.g.management.scope(target, context), parts = input.split(/\s+/);
      if (parts.length > 1) { const project = scope.type === 'group' ? this.store.group(scope.target ?? scope.chatId) : parts[1]; return this.create(scope, project, parts.slice(scope.type === 'group' ? 1 : 2).join(' ')); }
      return this.list(scope);
    }
    if (target.rootMessageId !== current.target.rootMessageId) throw new Error('协作话题根消息不匹配。');
    if (context.files?.length || context.imageKeys?.length) throw new Error('协作入口目前使用文字需求；请将相关材料保存到项目并说明路径。');
    const scope = { ...current.scope, target: current.target };
    if (/^\/(answer|approve|deny)(?:\s|$)/.test(input)) { const [command, ...args] = input.split(/\s+/); return this.g.answer(target, command, args); }
    if (['/status', '/collab', '/collab status'].includes(input)) { await this.reconcile(current.id); return this.panel(current.id); }
    if (['/stop', '/collab pause'].includes(input)) return this.pause(current.id);
    if (input === '/collab discuss') return this.restart(current.id);
    if (input === '/collab continue') {
      if (current.approvedRevision !== current.requirementRevision || !current.executor) throw new Error('当前需求尚未确认方案，请重新讨论。');
      return this.approve(scope, current.id, current.revision, current.executor);
    }
    if (input.startsWith('/collab start ')) return this.approve(scope, current.id, current.revision, input.slice(14).trim());
    if (input.startsWith('/collab plan ')) {
      if (this.outstanding(current.id).length || this.launchesFor(current.id)) throw new Error('请先暂停当前阶段。');
      this.change(current.id, { plan: text(input.slice(13)), approvedRevision: null, state: 'awaiting_plan' }); return this.panel(current.id);
    }
    if (input.startsWith('/collab ask ')) { const [, , backend, ...words] = input.split(/\s+/); return this.ask(current.id, backend, words.join(' ')); }
    if (input === '/help') return this.g.notice(target, HELP, '协作帮助');
    if (input.startsWith('/')) throw new Error('这是协作话题，请用 /help 查看协作命令。');
    return this.supplement(current.id, input);
  }
  async list(scope, page = 0, messageId) {
    const rows = this.store.collaborationRecords().filter(row => !row.evolutionId && this.visible(scope, row)).reverse();
    const pages = Math.max(1, Math.ceil(rows.length / 10)); page = Math.max(0, Math.min(Number.isSafeInteger(page) ? page : 0, pages - 1));
    const selected = rows.slice(page * 10, (page + 1) * 10).map(row => this.validateReview(row.id));
    return this.g.management.send(scope, 'Agent 协作', button => [
      md(`第 ${page + 1}/${pages} 页 · ${rows.length} 个协作`),
      cardForm('collab_create', [cardSelect('project', '项目', (scope.type === 'private' ? Object.keys(this.g.config.projects) : [this.store.group(scope.target ?? scope.chatId)]).map(name => [name, name]), scope.type === 'private' ? Object.keys(this.g.config.projects)[0] : this.store.group(scope.target ?? scope.chatId)), ...discussionFields(), cardInput('requirement', '给 Codex 和 Claude 的需求', '', { multiline: true, required: true }), button('开始讨论', 'collabCreate', {}, { submit: true, primary: true, name: 'collab_create_submit' })]),
      ...selected.flatMap(row => [md(`${esc(row.project)} · ${STATES[row.state]}\n${esc(row.requirement.slice(0, 180))}`), button('查看协作', 'collabOpen', { id: row.id })]),
      ...(!rows.length ? [md('暂无协作任务。')] : []),
      ...(page ? [button('上一页', 'collabList', { page: page - 1 })] : []),
      ...(page + 1 < pages ? [button('下一页', 'collabList', { page: page + 1 })] : []),
      button('刷新', 'collabList', { page }),
    ], () => true, { view: 'collaborationList', messageId });
  }
  panel(id) {
    const previous = this.panels.get(id) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(async () => {
      if (this.row(id).evolutionId) return;
      const row = this.validateReview(id); if (!row.target || this.g.stopped) return;
      const scope = { ...row.scope, target: row.target };
      const result = await this.g.management.send(scope, '协作状态', button => {
        const data = { id, revision: row.revision }, settings = discussionSettings(row), phases = discussionPhases(row);
        const current = row.stage === 'discussion' ? phases[row.cursor] : null;
        const discussion = `模式：${MODES[settings.discussionMode]} · ${AGENTS[settings.firstSpeaker]} 先手${current ? `\n讨论进度：${row.cursor + 1}/${phases.length} · ${AGENTS[current[0]]} · ${current[1]}` : ''}`;
        const elements = [md(`${esc(row.project)} · **${STATES[row.state]}**\n协作：${id}\n阶段：${esc(STAGES[row.stage] ?? row.stage ?? '准备')} · 修复 ${row.repairCount}/3\n执行者：${row.executor ?? '未指定'} · 审查者：${row.reviewer ?? '未指定'}\n${discussion}\n需求修订：${row.requirementRevision}${row.reviewSnapshot ? `\n审查版本：${row.reviewSnapshot.id}\n${esc(row.reviewSnapshot.scope)}` : ''}${row.error ? '\n待处理：' + esc(row.error) : ''}${row.deliveryError ? '\n交付：' + esc(row.deliveryError) : ''}`), buttonRow(button('刷新', 'collabRefresh', { id }), button('暂停', 'collabPause', data), button('完整需求与方案', 'collabText', { id }))];
        if (['awaiting_plan', 'paused', 'completed'].includes(row.state) && row.plan) {
          elements.push(cardForm('collab_start', [
            ...(row.plan.length <= 1000 ? [cardInput('plan', '确认方案（可修改）', row.plan, { multiline: true, required: true })] : [md('方案较长，请查看完整方案；需修改时使用 /collab plan 完整文本。开始按钮确认已保存的完整方案。')]),
            cardSelect('executor', '执行者（另一方审查）', [['codex', 'Codex'], ['claude', 'Claude']], row.executor ?? 'codex'),
            button('确认方案并开始', 'collabStart', data, { submit: true, primary: true, name: 'collab_start_submit' }),
          ]));
        }
        if (['awaiting_plan', 'paused', 'completed'].includes(row.state)) elements.push(cardForm('collab_restart', [...discussionFields(row), button('重新讨论', 'collabDiscuss', data, { submit: true, name: 'collab_restart_submit' })]), cardForm('collab_ask', [cardSelect('backend', '指定回答', [['codex', 'Codex'], ['claude', 'Claude']], 'codex'), cardInput('question', '问题', '', { multiline: true, required: true }), button('只读回答', 'collabAsk', data, { submit: true, name: 'collab_ask_submit' })]));
        return elements;
      }, () => this.row(id).revision === row.revision, { view: 'collaboration', messageId: row.panelMessageId });
      if (result?.messageId) this.store.setCollaborationPanel(id, result.messageId);
    }).catch(error => { this.g.diagnostic('collaboration.panel_failed', { collaborationId: id }, error); });
    this.panels.set(id, work); void work.finally(() => { if (this.panels.get(id) === work) this.panels.delete(id); });
    return this.track(work);
  }
  async handle(scope, operation, data, form) {
    if (operation === 'collabCreate') return this.create(scope, form.project, form.requirement, form);
    const row = this.check(scope, data.id, ['collabOpen', 'collabRefresh', 'collabText'].includes(operation) ? undefined : data.revision);
    switch (operation) {
      case 'collabOpen':
        if (!sameTarget(scope.target, row.target)) await this.g.notice(scope.target, `协作 ${row.id}\n${row.project} · ${STATES[row.state]}\n请在原话题继续：${row.target?.chatId ?? row.scope.chatId} / ${row.target?.topicId ?? '创建未确认'}`);
        return this.panel(row.id);
      case 'collabRefresh': await this.reconcile(row.id); return this.panel(row.id);
      case 'collabText': return this.g.say(scope.target, `需求：\n${row.requirement}\n\n完整方案：\n${row.plan ?? '尚未生成'}${row.review ? '\n\n审查结论：\n' + JSON.stringify(row.review) : ''}`);
      case 'collabPause': return this.pause(row.id);
      case 'collabStart': return this.approve(scope, row.id, row.revision, form.executor, form.plan);
      case 'collabDiscuss': return this.restart(row.id, form);
      case 'collabAsk': return this.ask(row.id, form.backend, form.question);
      default: throw new Error('未知协作操作。');
    }
  }
}
