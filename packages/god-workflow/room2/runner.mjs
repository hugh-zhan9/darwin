import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorkbenchError, requireValue } from '../../god-core/errors.mjs';
import { assertExecutable, canExecute } from '../../god-core/runtime-compat.mjs';
import {
  createRoom2Workspace, diffSummary, discoverRepositories, git, grantDirectory, grantRoom2Workspace,
  inspectRoom2Workspace, projectDirectory, removeRoom2Workspace, snapshotRepoBaseline, within
} from '../../god-core/workspaces.mjs';
import { safeError } from '../../../src/diagnostics.mjs';
import { memoryRecallRecord } from '../../god-integrations/hindsight.mjs';
import { DEFAULT_ROOM2_BACKENDS, Room2McpBridge, buildRoom2Tools, createRoom2McpServer, createRoom2ToolExecutor, parseMentions } from './tools.mjs';
import { getPlaybook } from './playbooks.mjs';
import { buildInitialPrompt, buildWakeupPrompt } from './prompts.mjs';
import { AGENT_ASK_KINDS, answerAsk, assertHumanAskActor, closeOpenAsks, createAsk, getAsk, listAsks } from './asks.mjs';
import { applyConflictResolution, createConflictWithAsk, getConflict, insertLesson, isRejectionVerdict, listConflicts, listLessons, validateConflictChoice } from './conflicts.mjs';
import {
  BUDGET_METRIC_LABELS, budgetAskOptions, evaluateBudget, formatBudgetBreachDetail,
  measureRoomUsage, normalizeBudget, parseStoredBudget, raiseBudgetForBreach, suggestedRaisedLimit
} from './budget.mjs';
import { buildCoordinatorGateHookScript, evaluateCoordinatorTool, normalizeCoordinatorPolicy, parseStoredCoordinatorPolicy } from './coordinator-gate.mjs';
import { DEFAULT_MAX_CI_RETRIES, Room2PrTracker, extractPrRefsFromMessages } from './pr-tracker.mjs';

const supportedBackends = ['codex', 'claude', 'agy'];
const kinds = ['chat', 'brief', 'handoff', 'verdict', 'notice'];
const stallNoticePrefix = '房间已空闲';
const stallNotice = '房间已空闲，请检查进展：若目标已完成请调用 room_complete(summary) 收口；若仍需推进或等待用户确认请明确说明。';
const messageView = row => ({
  id: row.id, seq: row.seq, senderKind: row.sender_kind, senderName: row.sender_name,
  mentions: JSON.parse(row.mentions_json), kind: row.kind, body: row.body, createdAt: row.created_at
});

function sanitizeActivity(event) {
  const since = Date.now();
  if (event.type === 'message' || event.type === 'delta') return { kind: 'writing', label: '正在撰写回复', since };
  if (event.type === 'thinking') return { kind: 'thinking', label: '正在思考分析', since };
  if (!['tool', 'progress', 'tool_progress', 'item'].includes(event.type)) return null;

  // Codex prefixes progress with the item type, Claude and AGY with the tool name.
  const source = event.toolName ?? event.tool_name ?? event.tool?.name ?? event.tool ?? event.name ??
    event.item?.tool ?? event.item?.name ?? event.item?.type ?? event.text ?? '';
  const tool = String(source).replace(/^(?:正在处理：(?:mcpToolCall\s+)?|\w+ 正在执行：)/, '').trim();
  if (/^(?:mcp__room2__)?(?:board_post|board_read|member_add|member_kill|ask_create|conflict_declare|lesson_record|room_status|room_complete)\b/i.test(tool))
    return { kind: 'room', label: '正在同步小黑屋', since };
  if (/^(?:read|search|grep|view)/i.test(tool)) return { kind: 'read', label: '正在查阅代码', since };
  if (/^(?:edit|write|fileChange|apply_patch)/i.test(tool)) return { kind: 'edit', label: '正在编辑文件', since };
  if (/^(?:bash|commandExecution|exec)/i.test(tool)) return { kind: 'command', label: '正在执行命令', since };
  return { kind: 'tool', label: '正在调用工具', since };
}

function worktreeSnapshot(room, member, removed) {
  const { name, branch, base_commit, workspace_path } = member;
  return {
    name, branch, ...diffSummary(room.repoRoots[0], base_commit, 'refs/heads/' + branch),
    merged: inspectRoom2Workspace(room.directory, workspace_path, branch).merged, removed, capturedAt: Date.now()
  };
}

function validateText(text) {
  requireValue(typeof text === 'string' && text.trim() && text.length <= 20000 && !text.includes('\0'),
    'invalid_message', '消息不能为空、包含 NUL 或超过 20000 字符。', 400);
}

function normalizeRequirementRef(ref) {
  if (ref === undefined) return;
  requireValue(ref && Object.getPrototypeOf(ref) === Object.prototype, 'invalid_request', '需求引用必须为对象。', 400);
  const fields = ['sourceId', 'type', 'objectId', 'title', 'sourceUrl'];
  const keys = Object.keys(ref);
  requireValue(keys.length && keys.every(key => fields.includes(key)), 'invalid_request', '需求引用字段无效。', 400);
  const normalized = {};
  for (const key of fields) {
    if (!Object.hasOwn(ref, key)) continue;
    const value = typeof ref[key] === 'string' && ref[key].trim();
    requireValue(value && value.length <= 300,
      'invalid_request', '需求引用字段必须为非空字符串且不超过 300 字符。', 400);
    normalized[key] = value;
  }
  return normalized;
}

export class Room2Runner {
  constructor(workflow) {
    this.w = workflow;
    this.db = workflow.db;
    this.g = workflow.g;
    this.config = workflow.config;
    this.store = this.g.store;
    this.sql = this.store.db;
    this.dispatching = new Map();
    this.turns = new Map();
    this.materializedHookRooms = new Set();
    this.recalledLessonsCache = new Map();
    this.bridge = new Room2McpBridge(this);
    this.prTracker = new Room2PrTracker({
      gh: this.config.room2PrCli,
      maxCiRetries: this.config.room2MaxCiRetries ?? DEFAULT_MAX_CI_RETRIES
    });
    this.stallMs = this.config.room2StallMs ?? 60000;
    if (this.stallMs > 0) this.timer = setInterval(() => {
      try { this.checkStalls(); }
      catch (error) { this.g.log?.('Room2 空闲检查失败：' + safeError(error)); }
    }, this.stallMs).unref();
  }

  owns(id) { return this.db.get('delivery', id)?.executionMode === 'room/v2'; }

  room(id) {
    const delivery = this.db.get('delivery', id);
    requireValue(delivery?.executionMode === 'room/v2', 'not_found', '房间不存在。', 404);
    assertExecutable(delivery);
    const room = this.sql.prepare('SELECT * FROM wb_room2_rooms WHERE id=?').get(id);
    return {
      ...room,
      delivery,
      directory: delivery.directory,
      repoRoots: JSON.parse(room.repo_roots_json),
      budget: parseStoredBudget(room.budget_json, this.config),
      budgetState: room.budget_state_json ? JSON.parse(room.budget_state_json) : null,
      coordinatorPolicy: parseStoredCoordinatorPolicy(room.coordinator_policy_json),
      confirmBriefing: Boolean(delivery.confirmBriefing),
      briefingState: delivery.briefingState ?? null,
      briefingAskId: delivery.briefingAskId ?? null,
      scoutMembers: Array.isArray(delivery.scoutMembers) ? delivery.scoutMembers : [],
      pr: delivery.room2Pr ?? null
    };
  }

  hydrateMember(roomId, row) {
    if (!row) return row;
    const delivery = this.db.get('delivery', roomId);
    const scouts = Array.isArray(delivery?.scoutMembers) ? delivery.scoutMembers : [];
    if (row.role === 'worker' && scouts.includes(row.name)) return { ...row, role: 'scout' };
    return row;
  }

  members(id) {
    const delivery = this.db.get('delivery', id);
    const scouts = new Set(Array.isArray(delivery?.scoutMembers) ? delivery.scoutMembers : []);
    return this.sql.prepare('SELECT * FROM wb_room2_members WHERE room_id=? ORDER BY created_at, rowid')
      .all(id)
      .map(row => (row.role === 'worker' && scouts.has(row.name) ? { ...row, role: 'scout' } : row));
  }

  member(id, name) {
    return this.hydrateMember(id, this.sql.prepare('SELECT * FROM wb_room2_members WHERE room_id=? AND name=?').get(id, name));
  }

  setMemberState(id, name, state, runId = null) {
    this.sql.prepare('UPDATE wb_room2_members SET state=?, active_run_id=?, updated_at=? WHERE room_id=? AND name=?')
      .run(state, runId, Date.now(), id, name);
  }

  setRoomState(room, state, patch, hops = room.hop_count) {
    this.sql.prepare('UPDATE wb_room2_rooms SET state=?, hop_count=?, revision=revision+1, updated_at=? WHERE id=?')
      .run(state, hops, Date.now(), room.id);
    if (patch) this.db.update('delivery', room.id, room.delivery.revision, patch);
  }

  enabledBackends() {
    if (Array.isArray(this.config.room2Backends) && this.config.room2Backends.length) {
      const configured = [...new Set(this.config.room2Backends.filter(b => supportedBackends.includes(b)))];
      if (configured.length) return configured;
    }
    return DEFAULT_ROOM2_BACKENDS;
  }

  availableBackends() {
    return this.enabledBackends().filter(b => this.g.agents.get(b)?.available);
  }

  async resolveModel(backend, cwd, model) {
    const enabled = this.enabledBackends();
    requireValue(enabled.includes(backend), 'agent_unavailable', `小黑屋当前仅启用 ${enabled.join('、')}，不支持 ${backend}。`, 400);
    const agent = this.g.agents.get(backend);
    requireValue(agent?.available, 'agent_unavailable', '所选 Agent 不可用。');
    requireValue(model === undefined || typeof model === 'string' && model.trim(), 'invalid_model', '模型无效。', 400);
    const configured = await agent.configuredModel?.(cwd, model) ?? model ?? '';
    return configured ? (agent.resolveModel ? await agent.resolveModel(undefined, configured) : configured) : '';
  }

  queue(id) {
    this.w.track(this.schedule(id).catch(error => this.g.log?.('Room2 调度失败：' + safeError(error))));
  }

  async start({
    projectId, title, goal, directory, playbookId, coordinatorBackend, coordinatorModel,
    sourceKey = null, requirementRef, notifyFeishu = false, budget, coordinatorMode, allowGitMerge,
    confirmBriefing = false, requestKey
  }) {
    const project = this.w.project(projectId);
    requireValue(typeof title === 'string' && title.trim(), 'invalid_title', '请输入房间标题。', 400);
    validateText(goal);
    requireValue(typeof confirmBriefing === 'boolean', 'invalid_request', 'confirmBriefing 必须为布尔值。', 400);
    const playbook = getPlaybook(playbookId);
    requireValue(playbookId == null || playbookId === '' || playbook, 'invalid_playbook', '未知的小黑屋剧本。', 400);
    requirementRef = normalizeRequirementRef(requirementRef);
    const effectiveBudget = budget !== undefined ? normalizeBudget(budget, this.config) : null;
    const coordinatorPolicy = normalizeCoordinatorPolicy({ coordinatorMode, allowGitMerge });
    const dir = projectDirectory(this.config, projectId, directory);
    grantDirectory(this.config, projectId, dir);
    let root;
    try { root = git(dir, ['rev-parse', '--show-toplevel']); }
    catch (error) { if (error.status !== 128) throw error; }
    const repoRoots = root ? [projectDirectory(this.config, projectId, root)] :
      discoverRepositories(this.config, projectId, dir).repositories.map(repo => repo.path);
    const branch = root ? git(dir, ['branch', '--show-current']) || null : null;
    const enabled = this.enabledBackends();
    const fallbackBackend = this.availableBackends()[0] ?? enabled[0];
    const backend = coordinatorBackend ?? (enabled.includes(project.executor) && this.g.agents.get(project.executor)?.available ? project.executor : fallbackBackend);
    const model = await this.resolveModel(backend, dir, coordinatorModel);
    const repoBaselines = repoRoots.map(snapshotRepoBaseline);
    const op = this.db.operation('room2-start:' + projectId, requestKey, {
      title, goal, directory: dir, playbookId: playbook?.id, coordinatorBackend, coordinatorModel,
      sourceKey, requirementRef, notifyFeishu: !!notifyFeishu,
      ...(effectiveBudget ? { budget: effectiveBudget } : {}),
      ...(coordinatorMode !== undefined || allowGitMerge !== undefined ? { coordinatorPolicy } : {}),
      ...(confirmBriefing ? { confirmBriefing: true } : {})
    }, () => {
        const roomId = randomUUID(), now = Date.now();
        this.sql.prepare(`INSERT INTO wb_room2_rooms
          (id, source_key, title, goal, project, repo_roots_json, state, budget_json, coordinator_policy_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`)
          .run(roomId, sourceKey, title, goal, projectId, JSON.stringify(repoRoots), effectiveBudget ? JSON.stringify(effectiveBudget) : null, JSON.stringify(coordinatorPolicy), now, now);
        this.sql.prepare(`INSERT INTO wb_room2_members
          (room_id, name, role, backend, model, workspace_mode, workspace_path, branch, state, added_by, created_at, updated_at)
          VALUES (?, 'coordinator', 'coordinator', ?, ?, 'inherit', ?, ?, 'queued', 'user', ?, ?)`)
          .run(roomId, backend, model, dir, branch, now, now);
        this.insertMessage(roomId, { seq: 1, senderKind: 'user', senderName: 'user', kind: 'brief', text: goal, mentions: ['coordinator'] });
        let briefingAsk = null;
        if (confirmBriefing) {
          briefingAsk = createAsk(this.sql, roomId, {
            kind: 'approval',
            title: '确认 Briefing 方案并启动实施',
            detail: '当前房间处于 Briefing 阶段：coordinator 与只读 scout 可查阅代码并声明共享路径冲突；非 scout 执行成员将在你批准本请求后解锁召集与派发。',
            options: [
              { id: 'approve', label: '确认方案并开始执行', description: '通过 Briefing 门禁，允许召集并派发执行成员。' },
              { id: 'cancel', label: '取消房间', description: '终止本次小黑屋任务，不再派发任何执行成员。' }
            ],
            allowCustom: false,
            meta: { briefingGate: true, action: 'confirm_briefing' },
            fromMember: 'system'
          });
        }
        this.db.save('delivery', {
          id: roomId, executionMode: 'room/v2', minReader: 4, roomId, project: projectId, title, stage: 'room',
          state: 'running', active: true, directory: dir, repositories: repoRoots, notifyFeishu: !!notifyFeishu,
          repoBaselines, playbookId: playbook?.id ?? null, completionPolicy: playbook?.completionPolicy ?? null,
          summary: goal.slice(0, 200), sourceKey, ...(requirementRef ? { requirementRef } : {}),
          ...(confirmBriefing ? { confirmBriefing: true, briefingState: 'briefing', briefingAskId: briefingAsk.askId, scoutMembers: [] } : {}),
          createdAt: now
        });
        return {
          deliveryId: roomId, roomId, state: 'active',
          ...(confirmBriefing ? { briefingState: 'briefing', briefingAskId: briefingAsk.askId } : {}),
          created: true
        };
      });
    if (op.duplicate) return { ...op.result, created: false };
    this.w.changed(op.result.roomId);
    this.queue(op.result.roomId);
    return op.result;
  }

  insertMessage(roomId, { seq, senderKind, senderName, kind, text, mentions, requestKey = randomUUID() }) {
    const id = randomUUID();
    this.sql.prepare(`INSERT INTO wb_room2_messages
      (room_id, seq, id, request_key, sender_kind, sender_name, kind, body, mentions_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(roomId, seq, id, requestKey, senderKind, senderName, kind, text, JSON.stringify(mentions), Date.now());
    return { id, seq };
  }

  lastMessage(roomId) {
    return this.sql.prepare('SELECT * FROM wb_room2_messages WHERE room_id=? ORDER BY seq DESC LIMIT 1').get(roomId);
  }

  roomUsage(roomId, hopCount) {
    return measureRoomUsage(this.store, roomId, hopCount);
  }

  pauseForBudgetInTx(room, breach, usage, { patch = {}, noticeText, hops = room.hop_count } = {}) {
    const existingOpen = listAsks(this.sql, room.id, { status: 'open', kind: 'budget' })[0];
    const suggestedLimit = suggestedRaisedLimit(breach.metric, breach.limit, breach.observed);
    const ask = existingOpen ?? createAsk(this.sql, room.id, {
      kind: 'budget',
      title: '房间预算已达上限',
      detail: formatBudgetBreachDetail(breach, usage, suggestedLimit),
      options: budgetAskOptions(breach, suggestedLimit),
      allowCustom: false,
      meta: { metric: breach.metric, limit: breach.limit, observed: breach.observed, suggestedLimit, usage },
      fromMember: 'system'
    });
    const budgetState = { pausedByBudget: true, breach, askId: ask.askId, pausedAt: Date.now() };
    this.sql.prepare('UPDATE wb_room2_rooms SET budget_state_json=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(budgetState), Date.now(), room.id);
    this.setRoomState(room, 'paused', { ...patch, state: 'paused' }, hops);
    if (!existingOpen) {
      const seq = this.lastMessage(room.id).seq + 1;
      const body = noticeText ?? `已触发房间预算熔断（${breach.label}：${breach.observed} / ${breach.limit}），房间暂停。请在待决 Ask 中选择提高预算或结束房间。`;
      this.insertMessage(room.id, {
        seq, senderKind: 'system', senderName: 'system', kind: 'notice', text: body, mentions: ['user']
      });
    }
    return { ask, breach, usage };
  }

  hasInFlightMembers(roomId) {
    const prefix = roomId + '/';
    for (const key of this.dispatching.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return this.members(roomId).some(m => m.state === 'working');
  }

  checkBudgetSync(roomId, { phase = 'check' } = {}) {
    return this.db.atomic(() => {
      const room = this.room(roomId);
      if (room.state !== 'active') return null;
      const usage = this.roomUsage(roomId, room.hop_count);
      const breach = evaluateBudget(room.budget, usage, { phase });
      if (!breach) return null;
      // When maxTurns is reached at dispatch while another admitted turn is still
      // in flight, block launching the extra turn without cancelling the admitted
      // turn; when the in-flight turn completes, the queued turn triggers the pause.
      if (phase === 'dispatch' && breach.metric === 'maxTurns' && usage.turns <= breach.limit && this.hasInFlightMembers(roomId)) {
        return { deferred: true, breach, usage };
      }
      return { deferred: false, ...this.pauseForBudgetInTx(room, breach, usage) };
    });
  }

  async settleBudgetPause(roomId, tripped, { phase = 'check' } = {}) {
    if (!tripped || tripped.deferred) return tripped;
    const members = this.members(roomId);
    this.stopQueued(roomId, members);
    this.w.changed(roomId);
    const interruptWorking = !(phase === 'dispatch' && tripped.breach.metric === 'maxTurns' && tripped.usage.turns <= tripped.breach.limit);
    if (interruptWorking) {
      await Promise.all(members.filter(m => m.state === 'working').map(m => this.stopMember(m, 'interrupted')));
    }
    return tripped;
  }

  async enforceBudget(roomId, { phase = 'check' } = {}) {
    const tripped = this.checkBudgetSync(roomId, { phase });
    return this.settleBudgetPause(roomId, tripped, { phase });
  }

  listAsks(roomId, filter = {}) {
    this.room(roomId);
    return listAsks(this.sql, roomId, filter);
  }

  createAskByMember(roomId, callerName, { kind, title, detail = '', options = [], allowCustom } = {}) {
    requireValue(AGENT_ASK_KINDS.includes(kind), 'invalid_ask_kind', '成员仅可发起 question 或 approval 类型 Ask；路径冲突请用 conflict_declare。', 400);
    const ask = this.db.atomic(() => {
      const room = this.room(roomId);
      requireValue(room.state !== 'cancelled', 'room_cancelled', '房间已取消。');
      const caller = this.member(roomId, callerName);
      requireValue(caller && caller.state !== 'killed', 'member_inactive', '发件成员已失效。');
      const created = createAsk(this.sql, roomId, { kind, title, detail, options, allowCustom, fromMember: callerName });
      const seq = this.lastMessage(roomId).seq + 1;
      const optionHint = created.options.length ? `\n选项：${created.options.map(o => `\`${o.id}\` (${o.label})`).join(' / ')}` : '';
      this.insertMessage(roomId, {
        seq, senderKind: 'system', senderName: 'system', kind: 'notice',
        text: `成员 @${callerName} 发起人工决策（${created.kind} · v${created.version}）：${created.title}${created.detail ? '\n' + created.detail : ''}${optionHint}`,
        mentions: ['user']
      });
      if (room.state === 'active') {
        this.setRoomState(room, 'active', { state: 'waiting', summary: `${callerName}：${created.title}`.slice(0, 200) });
      }
      return created;
    });
    this.markPostedInTurn(roomId, callerName);
    this.w.changed(roomId);
    return ask;
  }

  async answerAsk(roomId, { askId, expectedVersion, choice, text, raiseTo, budgetPatch } = {}, { actorKind = 'user' } = {}) {
    assertHumanAskActor(actorKind);
    const outcome = this.db.atomic(() => {
      const room = this.room(roomId);
      requireValue(room.state !== 'cancelled', 'room_cancelled', '房间已取消。');
      const existing = getAsk(this.sql, roomId, askId);
      if (existing?.kind === 'budget' && choice === 'raise' && existing.status === 'open' && existing.version === expectedVersion) {
        raiseBudgetForBreach(room.budget, existing.meta, { raiseTo, budgetPatch });
      }
      const answered = answerAsk(this.sql, roomId, { askId, expectedVersion, actorKind, choice, text });
      let shouldQueue = false;
      let shouldCancelWorking = false;
      const members = this.members(roomId);
      const aliveNames = new Set(members.filter(m => m.state !== 'killed').map(m => m.name));

      if (answered.kind === 'conflict') {
        const conflict = applyConflictResolution(this.sql, roomId, answered.meta.conflictId, answered.answer.choice);
        const mentions = [...new Set(['coordinator', ...conflict.members].filter(n => aliveNames.has(n)))];
        const seq = this.lastMessage(roomId).seq + 1;
        this.insertMessage(roomId, {
          seq, senderKind: 'user', senderName: 'user', kind: 'chat',
          text: `已裁决路径冲突 \`${conflict.path}\`：采用 \`${conflict.choice}\`（涉及 ${conflict.members.map(m => '@' + m).join('、')}）。`,
          mentions
        });
        const remainingOpen = listAsks(this.sql, roomId, { status: 'open' }).length;
        if (room.state === 'active') {
          this.setRoomState(room, 'active', remainingOpen ? null : { state: 'running', active: true }, 0);
          for (const name of mentions) {
            const target = members.find(m => m.name === name);
            if (target && ['idle', 'stopped'].includes(target.state)) this.setMemberState(roomId, name, 'queued');
          }
          shouldQueue = true;
        }
      } else if (answered.kind === 'budget') {
        if (answered.answer.choice === 'raise') {
          const nextBudget = raiseBudgetForBreach(room.budget, answered.meta, { raiseTo, budgetPatch });
          const nextHops = answered.meta.metric === 'maxHops' ? 0 : room.hop_count;
          this.sql.prepare('UPDATE wb_room2_rooms SET budget_json=?, budget_state_json=NULL, updated_at=? WHERE id=?')
            .run(JSON.stringify(nextBudget), Date.now(), roomId);
          this.setRoomState(room, 'active', { state: 'running', active: true }, nextHops);
          this.queueUnread(roomId);
          const anyQueued = this.members(roomId).some(m => m.state === 'queued');
          const noticeMentions = anyQueued ? [] : ['coordinator'];
          const seq = this.lastMessage(roomId).seq + 1;
          this.insertMessage(roomId, {
            seq, senderKind: 'system', senderName: 'system', kind: 'notice',
            text: `用户已提高预算上限（${answered.meta.metric} → ${nextBudget[answered.meta.metric] ?? '不限'}），房间恢复执行。`,
            mentions: noticeMentions
          });
          if (!anyQueued) {
            const coord = this.member(roomId, 'coordinator');
            if (coord && ['idle', 'stopped'].includes(coord.state)) this.setMemberState(roomId, 'coordinator', 'queued');
          }
          shouldQueue = true;
        } else {
          const budgetState = { endedByBudget: true, askId: answered.askId, endedAt: Date.now() };
          this.sql.prepare('UPDATE wb_room2_rooms SET budget_state_json=?, updated_at=? WHERE id=?')
            .run(JSON.stringify(budgetState), Date.now(), roomId);
          closeOpenAsks(this.sql, roomId, { status: 'cancelled' });
          this.setRoomState(room, 'cancelled', { state: 'cancelled', active: false, summary: '预算达到上限，用户已选择结束房间。' });
          const seq = this.lastMessage(roomId).seq + 1;
          this.insertMessage(roomId, {
            seq, senderKind: 'system', senderName: 'system', kind: 'notice',
            text: '预算达到上限，用户已选择结束房间。', mentions: []
          });
          shouldCancelWorking = true;
        }
      } else if (answered.kind === 'approval' && answered.meta?.action === 'confirm_briefing') {
        if (answered.answer.choice === 'approve') {
          const remainingOpen = listAsks(this.sql, roomId, { status: 'open' }).length;
          const seq = this.lastMessage(roomId).seq + 1;
          const noteSuffix = answered.answer.text ? `（补充说明：${answered.answer.text}）` : '';
          this.insertMessage(roomId, {
            seq, senderKind: 'user', senderName: 'user', kind: 'chat',
            text: `已确认 Briefing 方案，解锁执行成员召集与派发。${noteSuffix}`,
            mentions: aliveNames.has('coordinator') ? ['coordinator'] : []
          });
          this.setRoomState(room, room.state, {
            briefingState: 'confirmed',
            briefingConfirmedAt: Date.now(),
            ...(room.state === 'active' && !remainingOpen ? { state: 'running', active: true } : {})
          }, 0);
          if (room.state === 'active') {
            this.queueUnread(roomId);
            const coord = members.find(m => m.name === 'coordinator');
            if (coord && ['idle', 'stopped'].includes(coord.state)) this.setMemberState(roomId, 'coordinator', 'queued');
            shouldQueue = true;
          }
        } else {
          closeOpenAsks(this.sql, roomId, { status: 'cancelled' });
          this.setRoomState(room, 'cancelled', {
            briefingState: 'cancelled',
            state: 'cancelled',
            active: false,
            summary: '用户已取消 Briefing 方案，房间已终止。'
          });
          const seq = this.lastMessage(roomId).seq + 1;
          this.insertMessage(roomId, {
            seq, senderKind: 'system', senderName: 'system', kind: 'notice',
            text: '用户已取消 Briefing 方案，房间已终止。', mentions: []
          });
          shouldCancelWorking = true;
        }
      } else {
        const chosenOpt = answered.answer.choice ? answered.options.find(o => o.id === answered.answer.choice) : null;
        const summaryParts = [
          chosenOpt ? `${chosenOpt.label} (\`${chosenOpt.id}\`)` : null,
          answered.answer.text || null
        ].filter(Boolean);
        let deliveryPatch = null;
        let primaryTarget = aliveNames.has(answered.from) ? answered.from : 'coordinator';
        const seq = this.lastMessage(roomId).seq + 1;
        if (answered.meta?.prCiFailure === true) {
          const isRetry = answered.answer.choice === 'retry';
          if (isRetry && answered.meta.ownerMember && aliveNames.has(answered.meta.ownerMember)) {
            primaryTarget = answered.meta.ownerMember;
          }
          const currentPr = room.delivery.room2Pr;
          if (currentPr && Array.isArray(currentPr.prs)) {
            const updatedPrs = currentPr.prs.map(p => {
              const matched = (answered.meta.prUrl && p.url === answered.meta.prUrl) || (answered.meta.prNumber && p.number === answered.meta.prNumber);
              if (!matched) return p;
              if (isRetry) {
                const nextRetries = (p.ciRetries ?? 0) + 1;
                const prevMax = p.maxCiRetries ?? currentPr.maxCiRetries ?? DEFAULT_MAX_CI_RETRIES;
                return {
                  ...p,
                  ciRetries: nextRetries,
                  maxCiRetries: Math.max(prevMax, nextRetries),
                  lastRetriedRunKey: answered.meta.runKey ?? p.lastRetriedRunKey ?? null,
                  lastRetrySeq: seq,
                  askId: null,
                  askRunKey: null
                };
              }
              return {
                ...p,
                askId: null,
                askRunKey: answered.meta.runKey ?? p.askRunKey ?? null
              };
            });
            deliveryPatch = {
              room2Pr: {
                ...currentPr,
                prs: updatedPrs,
                needsUser: updatedPrs.some(p => p.phase === 'ci_failed' && Boolean(p.askId))
              }
            };
          }
        }
        const mentions = aliveNames.has(primaryTarget) ? [primaryTarget] : [];
        this.insertMessage(roomId, {
          seq, senderKind: 'user', senderName: 'user', kind: 'chat',
          text: `已回答「${answered.title}」：${summaryParts.join(' — ')}`,
          mentions
        });
        const remainingOpen = listAsks(this.sql, roomId, { status: 'open' }).length;
        if (room.state === 'active') {
          const statePatch = remainingOpen ? deliveryPatch : { ...(deliveryPatch ?? {}), state: 'running', active: true };
          this.setRoomState(room, 'active', statePatch, 0);
          for (const name of mentions) {
            const target = members.find(m => m.name === name);
            if (target && ['idle', 'stopped'].includes(target.state)) this.setMemberState(roomId, name, 'queued');
          }
          shouldQueue = true;
        } else if (deliveryPatch) {
          this.setRoomState(room, room.state, deliveryPatch);
        }
      }
      return { ask: answered, shouldQueue, shouldCancelWorking };
    });

    if (outcome.shouldCancelWorking) {
      const members = this.members(roomId);
      this.stopQueued(roomId, members);
      this.cleanupRoomHooks(roomId);
      this.recalledLessonsCache.delete(roomId);
      this.w.changed(roomId);
      await Promise.all(members.filter(m => m.state === 'working').map(m => this.stopMember(m, 'cancelled')));
    } else {
      this.w.changed(roomId);
      if (outcome.shouldQueue) this.queue(roomId);
    }
    return { ask: outcome.ask, view: this.view(roomId) };
  }

  async confirmBriefing(roomId, { expectedVersion, choice = 'approve', text } = {}, { actorKind = 'user' } = {}) {
    assertHumanAskActor(actorKind);
    const room = this.room(roomId);
    requireValue(room.confirmBriefing && room.briefingAskId, 'briefing_not_enabled', '该房间未启用 Briefing 确认门禁。', 400);
    return this.answerAsk(roomId, { askId: room.briefingAskId, expectedVersion, choice, text }, { actorKind });
  }

  declareConflict(roomId, callerName, { path, members, detail = '' } = {}) {
    const result = this.db.atomic(() => {
      const room = this.room(roomId);
      requireValue(room.state !== 'cancelled', 'room_cancelled', '房间已取消。');
      if (callerName !== 'user') {
        const caller = this.member(roomId, callerName);
        requireValue(caller && caller.state !== 'killed', 'member_inactive', '发件成员已失效。');
      }
      const created = createConflictWithAsk(this.sql, roomId, { path, members, detail, declaredBy: callerName });
      const seq = this.lastMessage(roomId).seq + 1;
      this.insertMessage(roomId, {
        seq, senderKind: 'system', senderName: 'system', kind: 'notice',
        text: `检测到共享路径冲突 \`${created.conflict.path}\`（涉及 ${created.conflict.members.map(m => '@' + m).join('、')}），已发起冲突决策 Ask（v${created.ask.version}）。`,
        mentions: ['user']
      });
      if (room.state === 'active') {
        this.setRoomState(room, 'active', { state: 'waiting', summary: `路径冲突：${created.conflict.path}`.slice(0, 200) });
      }
      return created;
    });
    if (callerName !== 'user') this.markPostedInTurn(roomId, callerName);
    this.w.changed(roomId);
    return result;
  }

  async resolveConflict(roomId, { conflictId, choice, expectedVersion } = {}, { actorKind = 'user' } = {}) {
    assertHumanAskActor(actorKind);
    const room = this.room(roomId);
    requireValue(room.state !== 'cancelled', 'room_cancelled', '房间已取消。');
    const conflict = getConflict(this.sql, roomId, conflictId);
    requireValue(conflict, 'conflict_not_found', '冲突记录不存在。', 404);
    validateConflictChoice(choice, conflict.members);
    requireValue(conflict.choice === null, 'conflict_stale', '该冲突已完成决策，不能重复覆盖。', 409);
    const linkedAsk = conflict.askId ? getAsk(this.sql, roomId, conflict.askId) : null;
    requireValue(linkedAsk && linkedAsk.status === 'open', 'ask_stale', '冲突关联的 Ask 已关闭，请刷新。', 409);
    const version = expectedVersion !== undefined ? expectedVersion : linkedAsk.version;
    const answered = await this.answerAsk(roomId, { askId: linkedAsk.askId, expectedVersion: version, choice }, { actorKind });
    return { conflict: getConflict(this.sql, roomId, conflictId), ask: answered.ask, view: answered.view };
  }

  retainLessonToMemory(room, lesson) {
    const memory = this.w.memory;
    if (!memory || typeof memory.retain !== 'function') return;
    let projectTag = `project:${room.project}`;
    if (typeof memory.bankForProject === 'function') {
      try {
        const bank = memory.bankForProject(room.project);
        if (!bank?.enabled || !bank?.autoRetain) return;
        if (bank.tag) projectTag = bank.tag;
      } catch (error) {
        this.g.log?.('Room2 读取 Hindsight 项目配置失败：' + safeError(error));
        return;
      }
    }
    const task = Promise.resolve()
      .then(() => memory.retain({
        projectId: room.project,
        title: `Room2 Lesson (${room.title})`,
        content: lesson.text,
        kind: 'room2-lesson',
        tags: [projectTag, 'room2-lesson'],
        documentId: `darwin:room2-lesson:${room.project}:${room.id}:${lesson.lessonId}`,
        metadata: {
          roomId: room.id,
          lessonId: lesson.lessonId,
          memberName: lesson.memberName,
          authorName: lesson.authorName,
          sourceSeq: lesson.sourceSeq ?? null
        }
      }))
      .catch(error => {
        this.g.log?.('Room2 返工经验写入 Hindsight 失败：' + safeError(error));
      });
    this.w.track(task);
  }

  async recallProjectLessons(room) {
    if (this.recalledLessonsCache.has(room.id)) return this.recalledLessonsCache.get(room.id);
    const memory = this.w.memory;
    if (!memory || typeof memory.recall !== 'function') return [];
    let projectTag = `project:${room.project}`;
    if (typeof memory.bankForProject === 'function') {
      try {
        const bank = memory.bankForProject(room.project);
        if (!bank?.enabled || !bank?.autoRecall) return [];
        if (bank.tag) projectTag = bank.tag;
      } catch (error) {
        this.g.log?.('Room2 读取 Hindsight 项目配置失败：' + safeError(error));
        return [];
      }
    }
    try {
      const results = await memory.recall({
        projectId: room.project,
        query: `${room.title}\n${room.goal}`.slice(0, 1000),
        limit: 8,
        tags: [projectTag, 'room2-lesson']
      });
      const items = Array.isArray(results)
        ? results
            .map(item => (typeof item === 'string' ? { text: item } : item && typeof item.text === 'string' ? item : null))
            .filter(Boolean)
            .slice(0, 8)
        : [];
      this.recalledLessonsCache.set(room.id, items);
      return items;
    } catch (error) {
      this.g.log?.('Room2 跨房间返工经验检索失败：' + safeError(error));
      return [];
    }
  }

  recordLesson(roomId, callerName, { targetMember = '*', text, sourceSeq = null } = {}) {
    const { room, lesson } = this.db.atomic(() => {
      const room = this.room(roomId);
      requireValue(room.state !== 'cancelled', 'room_cancelled', '房间已取消。');
      if (callerName !== 'user') {
        const caller = this.member(roomId, callerName);
        requireValue(caller && caller.state !== 'killed' && ['coordinator', 'verifier'].includes(caller.role),
          'forbidden', '只有协调员或验收员可以记录返工经验。', 403);
      }
      if (targetMember !== '*') {
        requireValue(this.member(roomId, targetMember), 'invalid_lesson', `目标成员不存在：${targetMember}`, 400);
      }
      const created = insertLesson(this.sql, roomId, { memberName: targetMember, authorName: callerName, sourceSeq, text });
      return { room, lesson: created };
    });
    this.retainLessonToMemory(room, lesson);
    this.w.changed(roomId);
    return lesson;
  }

  updateBudget(roomId, budgetPatch) {
    const nextBudget = this.db.atomic(() => {
      const room = this.room(roomId);
      requireValue(room.state !== 'cancelled', 'room_cancelled', '房间已取消。');
      const updated = normalizeBudget(budgetPatch, this.config, room.budget);
      const usage = this.roomUsage(roomId, room.hop_count);
      const stillBreached = evaluateBudget(updated, usage, { phase: 'dispatch' });
      this.sql.prepare('UPDATE wb_room2_rooms SET budget_json=?, budget_state_json=?, revision=revision+1, updated_at=? WHERE id=?')
        .run(JSON.stringify(updated), stillBreached ? room.budget_state_json : null, Date.now(), roomId);
      if (!stillBreached) closeOpenAsks(this.sql, roomId, { kind: 'budget', status: 'expired' });
      return updated;
    });
    this.w.changed(roomId);
    return { budget: nextBudget, view: this.view(roomId) };
  }

  isGatedMember(room, member) {
    return (member.role === 'coordinator' && room.coordinatorPolicy.mode === 'orchestrate_only') || member.role === 'scout';
  }

  roomHookRuntimeDir(roomId) {
    requireValue(typeof roomId === 'string' && /^[a-f0-9-]{36}$/.test(roomId), 'invalid_room', '房间 ID 无效。', 400);
    const stateRoot = realpathSync(this.config.stateDir);
    const base = join(stateRoot, 'room2-runtime');
    const baseEntry = lstatSync(base, { throwIfNoEntry: false });
    if (!baseEntry) mkdirSync(base, { mode: 0o700 });
    else requireValue(!baseEntry.isSymbolicLink() && baseEntry.isDirectory(), 'invalid_workspace', 'Room2 运行时目录不能包含链接。');
    requireValue(realpathSync(base) === base, 'invalid_workspace', 'Room2 运行时目录不能包含链接。');
    chmodSync(base, 0o700);
    const dir = join(base, roomId);
    const dirEntry = lstatSync(dir, { throwIfNoEntry: false });
    if (!dirEntry) mkdirSync(dir, { mode: 0o700 });
    else requireValue(!dirEntry.isSymbolicLink() && dirEntry.isDirectory(), 'invalid_workspace', 'Room2 运行时目录无效。');
    requireValue(realpathSync(dir) === dir && within(base, dir), 'invalid_workspace', 'Room2 运行时目录无效。');
    chmodSync(dir, 0o700);
    return dir;
  }

  cleanupMemberHook(roomId, memberName) {
    if (!this.config.stateDir || typeof roomId !== 'string' || !/^[a-f0-9-]{36}$/.test(roomId)) return;
    if (typeof memberName !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(memberName)) return;
    try {
      if (!existsSync(this.config.stateDir)) return;
      const stateRoot = realpathSync(this.config.stateDir);
      const base = join(stateRoot, 'room2-runtime', roomId);
      if (!existsSync(base) || lstatSync(base).isSymbolicLink()) return;
      const scriptPath = join(base, `${memberName}-pretooluse-hook.sh`);
      if (existsSync(scriptPath) && !lstatSync(scriptPath).isSymbolicLink() && within(base, realpathSync(scriptPath))) {
        rmSync(scriptPath, { force: true });
      }
    } catch {
      /* Best-effort member hook file cleanup. */
    }
  }

  cleanupRoomHooks(roomId) {
    this.materializedHookRooms.delete(roomId);
    if (!this.config.stateDir || typeof roomId !== 'string' || !/^[a-f0-9-]{36}$/.test(roomId)) return;
    try {
      if (!existsSync(this.config.stateDir)) return;
      const stateRoot = realpathSync(this.config.stateDir);
      const base = join(stateRoot, 'room2-runtime');
      if (!existsSync(base) || lstatSync(base).isSymbolicLink()) return;
      const dir = join(base, roomId);
      if (!existsSync(dir)) return;
      const stat = lstatSync(dir);
      if (!stat.isSymbolicLink() && within(base, realpathSync(dir))) {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      /* Best-effort cleanup of temp hook files on completion/cancel/dispose. */
    }
  }

  async materializeCoordinatorHook(roomId, memberName = 'coordinator', existingRegistration = null) {
    const room = this.room(roomId);
    const member = this.member(roomId, memberName);
    requireValue(member && member.state !== 'killed', 'member_inactive', '成员不存在或已移除。', 404);
    requireValue(/^[a-z0-9][a-z0-9_-]{0,31}$/.test(memberName), 'invalid_member', '成员名无效。', 400);
    let registration = existingRegistration;
    if (!registration) {
      await this.bridge.ensureStarted();
      registration = this.bridge.register(roomId, memberName);
    }
    const script = buildCoordinatorGateHookScript({ gateUrl: registration.gateUrl, token: registration.token });
    const runtimeDir = this.roomHookRuntimeDir(roomId);
    const scriptPath = join(runtimeDir, `${memberName}-pretooluse-hook.sh`);
    const existingScript = lstatSync(scriptPath, { throwIfNoEntry: false });
    if (existingScript) {
      requireValue(!existingScript.isSymbolicLink() && existingScript.isFile(), 'invalid_workspace', 'Hook 文件路径不能为符号链接或目录。');
    }
    const tmpPath = join(runtimeDir, `.${memberName}-pretooluse-hook.${randomUUID()}.tmp`);
    writeFileSync(tmpPath, script, { mode: 0o700, flag: 'wx' });
    chmodSync(tmpPath, 0o700);
    renameSync(tmpPath, scriptPath);
    this.materializedHookRooms.add(roomId);
    const env = {
      DARWIN_ROOM2_GATE_HOOK: scriptPath,
      DARWIN_ROOM2_GATE_URL: registration.gateUrl,
      DARWIN_ROOM2_ID: roomId,
      DARWIN_ROOM2_MEMBER: memberName,
      DARWIN_ROOM2_COORDINATOR_MODE: room.coordinatorPolicy.mode
    };
    return { gateUrl: registration.gateUrl, token: registration.token, script, runtimeDir, scriptPath, env };
  }

  evaluateGate(roomId, memberName, payload) {
    const room = this.room(roomId);
    const member = this.member(roomId, memberName);
    requireValue(member && member.state !== 'killed', 'member_inactive', '成员不存在或已移除。', 404);
    return evaluateCoordinatorTool(payload, { role: member.role, policy: room.coordinatorPolicy });
  }

  async createCoordinatorHook(roomId, memberName = 'coordinator', { materialize = false } = {}) {
    if (materialize) return this.materializeCoordinatorHook(roomId, memberName);
    this.room(roomId);
    const member = this.member(roomId, memberName);
    requireValue(member && member.state !== 'killed', 'member_inactive', '成员不存在或已移除。', 404);
    await this.bridge.ensureStarted();
    const registration = this.bridge.register(roomId, memberName);
    const script = buildCoordinatorGateHookScript({ gateUrl: registration.gateUrl, token: registration.token });
    return { gateUrl: registration.gateUrl, token: registration.token, script };
  }

  getPrStatus(roomId) {
    const room = this.room(roomId);
    if (room.delivery.room2Pr) return room.delivery.room2Pr;
    const refs = extractPrRefsFromMessages(this.readMessages(roomId, 0, 500), this.members(roomId));
    return {
      syncedAt: null,
      maxCiRetries: this.prTracker.maxCiRetries,
      prs: [],
      discoveredRefs: refs,
      primaryPhase: null,
      phase: null,
      needsUser: false,
      lastError: null
    };
  }

  async syncPrStatus(roomId, { maxCiRetries } = {}) {
    if (maxCiRetries !== undefined) {
      requireValue(Number.isSafeInteger(maxCiRetries) && maxCiRetries >= 0 && maxCiRetries <= 10, 'invalid_request', 'maxCiRetries 必须为 0–10 的整数。', 400);
    }
    const initialRoom = this.room(roomId);
    const initialMembers = this.members(roomId);
    const allMessages = this.sql.prepare('SELECT * FROM wb_room2_messages WHERE room_id=? ORDER BY seq').all(roomId).map(messageView);
    const existingState = initialRoom.delivery.room2Pr ?? null;

    const inspected = await this.prTracker.inspectRoomPrs({
      room: initialRoom,
      members: initialMembers,
      messages: allMessages,
      existingState
    });

    const outcome = this.db.atomic(() => {
      const room = this.room(roomId);
      const members = this.members(roomId);
      const currentState = room.delivery.room2Pr ?? null;
      const openAsks = listAsks(this.sql, roomId, { status: 'open' });
      const planned = this.prTracker.planCiRecovery({
        room,
        members,
        inspectedPrs: inspected.prs,
        existingState: currentState,
        openAsks,
        maxCiRetries
      });

      const retried = [];
      const asksOpened = [];
      let shouldQueue = false;
      let setWaiting = false;

      for (const dispatch of planned.retryDispatches) {
        if (room.state !== 'active') continue;
        const target = members.find(m => m.name === dispatch.ownerMember && m.state !== 'killed');
        if (!target) continue;
        const seq = this.lastMessage(roomId).seq + 1;
        this.insertMessage(roomId, {
          seq,
          senderKind: 'system',
          senderName: 'system',
          kind: 'notice',
          text: dispatch.message,
          mentions: [target.name]
        });
        if (['idle', 'stopped'].includes(target.state)) {
          this.setMemberState(roomId, target.name, 'queued');
          shouldQueue = true;
        }
        const tracked = planned.nextState.prs.find(p => (p.url || `#${p.number}`) === dispatch.prKey);
        if (tracked) tracked.lastRetrySeq = seq;
        retried.push({
          prNumber: dispatch.prNumber,
          ownerMember: target.name,
          retryCount: dispatch.retryCount,
          maxCiRetries: dispatch.maxCiRetries,
          seq
        });
      }

      for (const req of planned.exhaustedAsks) {
        if (room.state === 'cancelled') continue;
        const ask = createAsk(this.sql, roomId, {
          kind: 'question',
          title: req.title,
          detail: req.detail,
          options: req.options,
          allowCustom: true,
          meta: {
            prCiFailure: true,
            prNumber: req.prNumber,
            prUrl: req.prUrl,
            runKey: req.runKey,
            ownerMember: req.ownerMember,
            ciRetries: req.ciRetries,
            maxCiRetries: req.maxCiRetries
          },
          fromMember: 'system'
        });
        const seq = this.lastMessage(roomId).seq + 1;
        this.insertMessage(roomId, {
          seq,
          senderKind: 'system',
          senderName: 'system',
          kind: 'notice',
          text: `PR #${req.prNumber} CI 自动修复已达重试上限（${req.ciRetries}/${req.maxCiRetries}），已发起人工待决 Ask（v${ask.version}）：${req.title}`,
          mentions: ['user']
        });
        const tracked = planned.nextState.prs.find(p => (p.url || `#${p.number}`) === req.prKey);
        if (tracked) tracked.askId = ask.askId;
        asksOpened.push(ask);
        setWaiting = true;
      }

      planned.nextState.lastError = inspected.lastError;
      const freshDelivery = this.db.get('delivery', roomId);
      const patch = {
        room2Pr: planned.nextState,
        ...(setWaiting && room.state === 'active' ? { state: 'waiting', summary: asksOpened[0].title.slice(0, 200) } : {})
      };
      this.db.update('delivery', roomId, freshDelivery.revision, patch);

      return { pr: planned.nextState, retried, asksOpened, shouldQueue };
    });

    this.w.changed(roomId);
    if (outcome.shouldQueue) this.queue(roomId);
    return { pr: outcome.pr, retried: outcome.retried, asksOpened: outcome.asksOpened, view: this.view(roomId) };
  }

  postMessage(roomId, { senderKind, senderName, text, kind = 'chat', mentions, requestKey = randomUUID(), updateSummary = true }) {
    validateText(text);
    requireValue(kinds.includes(kind), 'invalid_kind', '公开板消息类型无效。', 400);
    requireValue(mentions === undefined || Array.isArray(mentions) && mentions.every(name => typeof name === 'string'),
      'invalid_mentions', '提及成员必须为字符串列表。', 400);
    const result = this.db.atomic(() => {
      const room = this.room(roomId);
      requireValue(room.state !== 'cancelled', 'room_cancelled', '房间已取消。');
      const old = this.sql.prepare('SELECT id, seq FROM wb_room2_messages WHERE room_id=? AND request_key=?').get(roomId, requestKey);
      if (old) return { ...old, duplicate: true, woken: [], queued: [] };

      const members = this.members(roomId);
      const senderMember = senderKind === 'member' ? members.find(m => m.name === senderName && m.state !== 'killed') : null;
      if (senderKind === 'member') requireValue(senderMember, 'member_inactive', '发件成员已失效。');
      const names = parseMentions(text, mentions, new Set(members.map(m => m.name)), senderName);
      const targets = members.filter(m => m.name !== senderName && m.state !== 'killed' && (names.includes('all') || names.includes(m.name)));
      const seq = this.lastMessage(roomId).seq + 1;
      const message = this.insertMessage(roomId, { seq, senderKind, senderName, text, kind, mentions: names, requestKey });

      // Automatically record carry-forward lessons when an independent verifier rejects work.
      const recordedLessons = [];
      if (senderKind === 'member' && kind === 'verdict' && senderMember.role === 'verifier' && isRejectionVerdict(text)) {
        const lessonText = text.trim().slice(0, 1000);
        const workerTargets = names.filter(n => !['coordinator', 'all', 'user'].includes(n) && members.some(m => m.name === n && m.role === 'worker'));
        if (workerTargets.length) {
          for (const targetName of workerTargets) {
            recordedLessons.push(insertLesson(this.sql, roomId, { memberName: targetName, authorName: senderName, sourceSeq: seq, text: lessonText }));
          }
        } else {
          recordedLessons.push(insertLesson(this.sql, roomId, { memberName: '*', authorName: senderName, sourceSeq: seq, text: lessonText }));
        }
      }

      const blockedByNonHopBudget = senderKind === 'user' && room.state === 'paused' && room.budgetState?.pausedByBudget &&
        evaluateBudget(room.budget, this.roomUsage(roomId, 0), { phase: 'dispatch' }) !== null;
      const resumed = senderKind === 'user' && ['paused', 'completed'].includes(room.state) && !blockedByNonHopBudget;
      const answered = senderKind === 'user' && room.state === 'active' && room.delivery.state === 'waiting';
      const needsUser = senderKind === 'system' && kind === 'notice' && room.state === 'active' && names.includes('user');
      const state = resumed ? 'active' : room.state;
      const hops = senderKind === 'user' ? 0 : room.hop_count + Number(senderKind === 'member' && targets.length > 0);
      const patch = {
        ...(resumed || answered ? { state: 'running', active: true } : {}),
        ...(needsUser ? { state: 'waiting' } : {}),
        ...(updateSummary && ['verdict', 'handoff', 'notice'].includes(kind) ? { summary: text.slice(0, 200) } : {})
      };
      if (resumed && room.budgetState?.pausedByBudget) {
        this.sql.prepare('UPDATE wb_room2_rooms SET budget_state_json=NULL, updated_at=? WHERE id=?').run(Date.now(), roomId);
        closeOpenAsks(this.sql, roomId, { kind: 'budget', status: 'expired' });
      }
      if (state === 'active' && senderKind === 'member' && targets.length && room.budget.maxHops !== null && hops > room.budget.maxHops) {
        const breach = { metric: 'maxHops', limit: room.budget.maxHops, observed: hops, label: BUDGET_METRIC_LABELS.maxHops };
        const paused = this.pauseForBudgetInTx(room, breach, this.roomUsage(roomId, hops), {
          patch, hops, noticeText: '已达到自动唤醒上限，房间暂停。请继续房间或在公开板发言。'
        });
        return { ...message, pausedByHopLimit: true, pausedByBudget: true, budgetAskId: paused.ask.askId, woken: [], queued: [], _recordedLessons: recordedLessons, _room: room };
      }
      this.setRoomState(room, state, Object.keys(patch).length ? patch : null, hops);
      const woken = [], queued = [];
      if (state === 'active') for (const target of targets) {
        if (['idle', 'stopped'].includes(target.state)) {
          this.setMemberState(roomId, target.name, 'queued');
          woken.push(target.name);
        } else queued.push(target.name);
      }
      return { ...message, woken, queued, _recordedLessons: recordedLessons, _room: room };
    });
    const recordedLessons = result._recordedLessons ?? [];
    const lessonRoom = result._room;
    delete result._recordedLessons;
    delete result._room;
    if (!result.duplicate) {
      if (recordedLessons.length && lessonRoom) {
        for (const lesson of recordedLessons) this.retainLessonToMemory(lessonRoom, lesson);
      }
      this.w.changed(roomId);
      this.queue(roomId);
    }
    return result;
  }

  async addMember(roomId, callerName, { name, role = 'worker', backend, model, workspaceMode, brief }) {
    const room = this.room(roomId);
    const validateCaller = () => {
      const caller = this.member(roomId, callerName);
      requireValue(caller && caller.state !== 'killed' &&
        (caller.role === 'coordinator' && ['worker', 'verifier', 'scout'].includes(role) || caller.role === 'worker' && role === 'worker'),
      'forbidden', '该成员不能添加所选角色。', 403);
      return caller;
    };
    const caller = validateCaller();
    requireValue(typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) &&
      !['all', 'user', 'system', 'coordinator'].includes(name), 'invalid_member', '成员名无效。', 400);
    validateText(brief);
    const validateRoom = () => {
      const currentRoom = this.room(roomId);
      requireValue(currentRoom.state !== 'cancelled', 'room_cancelled', '房间已取消。');
      requireValue(!this.member(roomId, name), 'member_exists', '房间已存在同名成员。');
      if (currentRoom.briefingState === 'briefing' && role !== 'scout') {
        throw new WorkbenchError(
          'briefing_not_confirmed',
          '当前房间处于 Briefing 阶段，需用户确认 confirm_briefing Ask 后才能召集非 scout 执行成员。',
          409
        );
      }
    };
    validateRoom();
    backend ??= caller.backend;
    workspaceMode ??= (role === 'verifier' || role === 'scout' || !room.repoRoots.length) ? 'inherit' : 'worktree';
    requireValue(['inherit', 'worktree'].includes(workspaceMode), 'invalid_workspace', '成员工作区模式无效。', 400);
    if (role === 'scout') {
      requireValue(workspaceMode === 'inherit', 'invalid_workspace', 'scout 为只读角色，仅支持 inherit 工作区模式。', 400);
    }
    requireValue(workspaceMode !== 'worktree' || room.repoRoots.length, 'invalid_workspace', '独立工作区需要 Git 仓库。', 400);
    model = await this.resolveModel(backend, room.directory, model);
    validateCaller();
    validateRoom();

    const branch = workspaceMode === 'worktree' ? `room/${roomId.slice(0, 8)}/${name}` : null;
    const workspace = branch ? createRoom2Workspace(this.config, roomId, name, room.repoRoots[0], branch) : null;
    const workspacePath = workspace?.path ?? room.directory, now = Date.now();
    const dbRole = role === 'scout' ? 'worker' : role;
    this.db.atomic(() => {
      this.sql.prepare(`INSERT INTO wb_room2_members
        (room_id, name, role, backend, model, workspace_mode, workspace_path, branch, base_commit, state, added_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?)`)
        .run(roomId, name, dbRole, backend, model, workspaceMode, workspacePath, branch, workspace?.base ?? null, callerName, now, now);
      if (role === 'scout') {
        const delivery = this.db.get('delivery', roomId);
        const scouts = Array.isArray(delivery.scoutMembers) ? delivery.scoutMembers : [];
        if (!scouts.includes(name)) {
          this.db.update('delivery', roomId, delivery.revision, { scoutMembers: [...scouts, name] });
        }
      }
    });
    const { seq: briefSeq } = this.postMessage(roomId, { senderKind: 'member', senderName: callerName, text: brief, kind: 'brief', mentions: [name] });
    return { name, role, backend, model, workspaceMode, workspacePath, branch, briefSeq };
  }

  async killMember(roomId, callerName, { name, reason = '', force = false }) {
    requireValue(typeof name === 'string' && typeof reason === 'string' && typeof force === 'boolean',
      'invalid_member', '移除成员的参数无效。', 400);
    const text = `成员 ${name} 已移除。${reason ? '原因：' + reason : ''}`;
    validateText(text);
    const room = this.room(roomId), target = this.member(roomId, name);
    requireValue(target, 'not_found', '成员不存在。', 404);
    const caller = this.member(roomId, callerName);
    requireValue(callerName === 'user' || caller && caller.state !== 'killed' && callerName !== name &&
      (caller.role === 'coordinator' || target.added_by === callerName), 'forbidden', '无权移除此成员。', 403);
    const worktreeCleaned = target.workspace_mode === 'worktree';
    if (target.state === 'killed') return { name, state: 'killed', worktreeCleaned };
    if (target.state === 'working') {
      if (!force) throw new WorkbenchError('member_busy', '成员仍在执行中，请等待其空闲或传 force: true 强制终止。', 409);
      await this.stopMember(target, 'interrupted');
    }
    const current = this.member(roomId, name);
    if (current.state === 'killed') return { name, state: 'killed', worktreeCleaned };
    requireValue(current.state !== 'working', 'member_busy', '成员已开始新轮次，未移除。');
    const snapshot = worktreeCleaned && target.branch && target.base_commit && worktreeSnapshot(room, target, true);
    this.db.atomic(() => {
      if (snapshot) {
        const delivery = this.db.get('delivery', roomId);
        const prior = (delivery.worktreeSnapshots ?? []).filter(item => item.name !== name);
        this.db.update('delivery', roomId, delivery.revision, { worktreeSnapshots: [...prior, snapshot] });
      }
      this.setMemberState(roomId, name, 'killed');
      this.insertMessage(roomId, { seq: this.lastMessage(roomId).seq + 1, senderKind: 'system', senderName: 'system', kind: 'notice', text, mentions: [] });
      if (worktreeCleaned) removeRoom2Workspace(this.config, room.repoRoots[0], room.directory, target.workspace_path, target.branch, { force });
    });
    this.stopDispatch(roomId, name);
    this.bridge.revoke(roomId, name);
    this.cleanupMemberHook(roomId, name);
    this.w.changed(roomId);
    return { name, state: 'killed', worktreeCleaned };
  }

  markPostedInTurn(roomId, memberName) {
    const member = this.member(roomId, memberName);
    const turn = this.turns.get(member?.session_id);
    if (turn && turn.runId === member.active_run_id) turn.posted = true;
  }

  async schedule(roomId) {
    if (this.w.closed || this.g.stopped) return;
    const room = this.room(roomId);
    if (room.state !== 'active') return;
    await Promise.all(
      this.members(roomId)
        .filter(m => m.state === 'queued' && !this.dispatching.has(roomId + '/' + m.name))
        .filter(m => !(room.briefingState === 'briefing' && !['coordinator', 'scout'].includes(m.role)))
        .map(m => this.dispatchMember(roomId, m.name))
    );
  }

  async dispatchMember(roomId, memberName) {
    const room = this.room(roomId), member = this.member(roomId, memberName), key = roomId + '/' + memberName;
    if (room.state !== 'active' || member.state !== 'queued' || this.dispatching.has(key)) return;
    if (room.briefingState === 'briefing' && !['coordinator', 'scout'].includes(member.role)) return;
    // Keep the allow path 100% synchronous through runs.create() + dispatching.set()
    // so concurrent schedule() calls and parallel queued members cannot double-dispatch
    // or overshoot maxTurns before the dispatch lock and run record are persisted.
    const budgetCheck = this.checkBudgetSync(roomId, { phase: 'dispatch' });
    if (budgetCheck) {
      if (!budgetCheck.deferred) await this.settleBudgetPause(roomId, budgetCheck, { phase: 'dispatch' });
      return;
    }
    const agent = this.g.agents.get(member.backend);
    const explicitModel = member.model && member.model !== 'default' ? member.model : undefined;
    let run, turn, sessionId = member.session_id;
    const queued = () => !this.w.closed && !this.g.stopped && this.dispatching.get(key) === run.id &&
      this.room(roomId).state === 'active' && this.member(roomId, memberName).state === 'queued' &&
      !(this.room(roomId).briefingState === 'briefing' && !['coordinator', 'scout'].includes(member.role));
    try {
      run = this.g.runs.create({
        source: 'workflow', workflowId: roomId, executionMode: 'room/v2', minReader: 4, project: room.project,
        backend: member.backend, model: explicitModel ?? null, cwd: member.workspace_path, access: 'write', sessionId: sessionId ?? null
      });
      this.dispatching.set(key, run.id);
      const job = this.g.runs.schedule(run, async () => {
        if (!queued()) return this.finishRun(run.id, 'cancelled');
        requireValue(agent?.available, 'agent_unavailable', '所选 Agent 不可用。');
        const gated = this.isGatedMember(room, member);
        const needsHookScript = gated && member.backend !== 'claude';
        const needsBridge = member.backend === 'agy' || needsHookScript;
        if (needsBridge) await this.bridge.ensureStarted();
        if (!queued()) return this.finishRun(run.id, 'cancelled');
        const registration = needsBridge ? this.bridge.register(roomId, memberName) : null;
        const bridgeServer = member.backend === 'agy' ? registration.server : null;
        let coordinatorHook = null;
        if (needsHookScript) {
          const mat = await this.materializeCoordinatorHook(roomId, memberName, registration);
          coordinatorHook = { runtimeDir: mat.runtimeDir, scriptPath: mat.scriptPath, gateUrl: mat.gateUrl, env: mat.env };
        }
        if (!queued()) return this.finishRun(run.id, 'cancelled');
        const preToolUse = gated && member.backend === 'claude'
          ? payload => evaluateCoordinatorTool(payload, { role: member.role, policy: room.coordinatorPolicy })
          : null;
        const activeBackends = this.availableBackends();
        const schemaBackends = activeBackends.length ? activeBackends : this.enabledBackends();
        if (!sessionId) {
          const session = await agent.create(member.workspace_path, 'write', {
            ...(explicitModel ? { model: explicitModel } : {}),
            ...(member.backend === 'codex' ? { extraTools: buildRoom2Tools(schemaBackends) } : {})
          });
          if (!queued()) return this.finishRun(run.id, 'cancelled');
          sessionId = session.id;
          this.sql.prepare('UPDATE wb_room2_members SET session_id=?, updated_at=? WHERE room_id=? AND name=?')
            .run(sessionId, Date.now(), roomId, memberName);
        } else await agent.resume(sessionId);
        if (!queued()) return this.finishRun(run.id, 'cancelled');

        let memoryContext;
        let recalledLessons = [];
        if (member.last_read_seq === 0) {
          let details = null;
          if (member.role === 'coordinator' && this.w.memory?.recallStageDetails) {
            details = await this.w.memory.recallStageDetails(room.project, { title: room.title, body: room.goal, stage: 'room' });
            if (!queued()) return this.finishRun(run.id, 'cancelled');
            if (details.status !== 'disabled') this.db.atomic(() => {
              const delivery = this.db.get('delivery', roomId);
              this.db.update('delivery', roomId, delivery.revision, { memoryRecall: memoryRecallRecord('room', details) });
            });
            memoryContext = details.text;
          }
          if (['coordinator', 'worker', 'scout'].includes(member.role)) {
            recalledLessons = await this.recallProjectLessons(room);
            if (!queued()) return this.finishRun(run.id, 'cancelled');
            if (!recalledLessons.length && Array.isArray(details?.items)) {
              const tagged = details.items.filter(item => Array.isArray(item?.tags) && item.tags.includes('room2-lesson'));
              if (tagged.length) {
                recalledLessons = tagged;
                this.recalledLessonsCache.set(room.id, tagged);
              }
            }
          }
        }
        const messages = this.readMessages(roomId, member.last_read_seq, -1);
        if (!messages.length) {
          this.setMemberState(roomId, memberName, 'idle');
          this.finishRun(run.id, 'cancelled');
          this.w.changed(roomId);
          return;
        }
        const freshRoom = this.room(roomId);
        const prompt = (member.last_read_seq === 0 ? buildInitialPrompt : buildWakeupPrompt)({
          room: freshRoom, member, members: this.members(roomId), messages, availableBackends: schemaBackends, memoryContext,
          playbook: member.role === 'coordinator' ? getPlaybook(freshRoom.delivery.playbookId) : undefined,
          coordinatorPolicy: freshRoom.coordinatorPolicy,
          conflicts: listConflicts(this.sql, roomId),
          lessons: listLessons(this.sql, roomId, member.role === 'coordinator' ? {} : { memberName }),
          recalledLessons
        });
        turn = { runId: run.id, turnId: null, posted: false, lastText: '', bridgeServer, coordinatorHook, preToolUse, activity: null, lastActivityEmitAt: 0 };
        this.store.updateRun(run.id, { sessionId });
        this.setMemberState(roomId, memberName, 'working', run.id);
        this.turns.set(sessionId, turn);
        this.dispatching.delete(key);
        this.w.changed(roomId);
        const onAccepted = (turnId, phase) => {
          if (this.turns.get(sessionId) !== turn) return;
          turn.turnId = turnId;
          if (phase === 'reserved') return;
          this.db.atomic(() => {
            this.sql.prepare('UPDATE wb_room2_members SET last_read_seq=?, updated_at=? WHERE room_id=? AND name=?')
              .run(messages.at(-1).seq, Date.now(), roomId, memberName);
            this.g.runs.accepted(run.id, sessionId, turnId);
          });
        };
        turn.started = preToolUse
          ? agent.start(sessionId, [{ type: 'text', text: prompt }], onAccepted, explicitModel, { preToolUse })
          : agent.start(sessionId, [{ type: 'text', text: prompt }], onAccepted, explicitModel);
        await turn.started;
      });
      await job.done;
    } catch (error) {
      if (turn ? this.turns.get(sessionId) !== turn : run && this.dispatching.get(key) !== run.id) return;
      this.setMemberState(roomId, memberName, 'stopped');
      if (turn) this.clearTurn(sessionId, roomId, memberName);
      this.bridge.revoke(roomId, memberName);
      if (run) this.finishRun(run.id, 'failed');
      if (!this.w.closed && this.room(roomId).state !== 'cancelled') {
        this.notice(roomId, `成员 ${memberName} 启动失败：${safeError(error)}`, [memberName === 'coordinator' ? 'user' : 'coordinator']);
      } else this.g.log?.('Room2 成员启动失败：' + safeError(error));
    } finally {
      if (run && this.dispatching.get(key) === run.id) {
        this.dispatching.delete(key);
        this.bridge.revoke(roomId, memberName);
        if (!this.w.closed && this.room(roomId).state === 'active' && this.member(roomId, memberName).state === 'queued') this.queue(roomId);
      }
    }
  }

  finishRun(runId, status) {
    const run = this.store.runRecord(runId);
    if (!run || run.executionEnded) return;
    this.store.updateRun(runId, { executionEnded: true });
    this.g.runs.finish(runId, status);
  }

  notice(roomId, text, mentions = [], options = {}) {
    return this.postMessage(roomId, { senderKind: 'system', senderName: 'system', kind: 'notice', text, mentions, ...options });
  }

  hasUnreadMention(member) {
    return !!this.sql.prepare(`SELECT 1 FROM wb_room2_messages AS m, json_each(m.mentions_json) AS mention
      WHERE m.room_id=? AND m.seq>? AND m.sender_name<>? AND mention.value IN (?, 'all') LIMIT 1`)
      .get(member.room_id, member.last_read_seq, member.name, member.name);
  }

  queueUnread(roomId) {
    for (const member of this.members(roomId)) {
      if (['idle', 'stopped'].includes(member.state) && this.hasUnreadMention(member)) this.setMemberState(roomId, member.name, 'queued');
    }
  }

  clearTurn(sessionId, roomId, member) {
    if (this.turns.delete(sessionId)) this.w.emit('room_activity', { roomId, member, activity: null });
  }

  async event(agent, event) {
    const rawMember = this.store.room2MemberBySession(event.sessionId);
    const member = rawMember ? this.hydrateMember(rawMember.room_id, rawMember) : null;
    const turn = this.turns.get(event.sessionId);
    if (!member || !turn || member.backend !== agent.id || turn.runId !== member.active_run_id ||
      turn.turnId !== event.runId || turn.stopping) return;
    if (event.type === 'message' && event.text) turn.lastText = event.text;
    const { room_id: roomId, name } = member;
    if (event.type !== 'completed') {
      const activity = sanitizeActivity(event);
      if (!activity) return;
      const now = activity.since;
      if (activity.kind === turn.activity?.kind) {
        if (now - turn.lastActivityEmitAt < (this.config.room2ActivityThrottleMs ?? 2000)) return;
        activity.since = turn.activity.since;
      }
      turn.activity = activity;
      turn.lastActivityEmitAt = now;
      this.w.emit('room_activity', { roomId, member: name, activity });
      return;
    }
    const state = this.room(roomId).state;
    try {
      if (state !== 'cancelled' && state !== 'completed' && event.status === 'completed' && !turn.posted && turn.lastText.trim()) {
        const text = turn.lastText.replaceAll('\0', '�');
        for (let start = 0; start < text.length;) {
          let end = start + 20000;
          if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
          const part = text.slice(start, end);
          if (part.trim()) this.postMessage(roomId, { senderKind: 'member', senderName: name, text: part, kind: 'chat' });
          start = end;
        }
      }
      if (state !== 'cancelled' && event.status !== 'completed') {
        this.notice(roomId, `成员 ${name} 执行结束（${event.status}）${event.error ? '：' + safeError(event.error) : '。'}`,
          [name === 'coordinator' ? 'user' : 'coordinator']);
      }
    } finally {
      this.clearTurn(event.sessionId, roomId, name);
      this.bridge.revoke(roomId, name);
      const current = this.member(roomId, name);
      if (current && current.state !== 'killed') this.setMemberState(roomId, name, 'idle');
      this.finishRun(turn.runId, event.status === 'unknown' ? 'failed' : event.status);
      const budgetPaused = await this.enforceBudget(roomId, { phase: 'after_turn' });
      const fresh = this.member(roomId, name);
      const activeRoom = !budgetPaused && this.room(roomId).state === 'active';
      const requeue = activeRoom && !!fresh && fresh.state !== 'killed' && this.hasUnreadMention(fresh);
      if (requeue) this.setMemberState(roomId, name, 'queued');
      const hasQueued = activeRoom && this.members(roomId).some(m => m.state === 'queued');
      this.w.changed(roomId);
      if (requeue || hasQueued) this.queue(roomId);
    }
  }

  stopDispatch(roomId, name) {
    const key = roomId + '/' + name, runId = this.dispatching.get(key);
    if (!runId) return;
    this.dispatching.delete(key);
    this.bridge.revoke(roomId, name);
    if (this.store.runRecord(runId).state === 'queued') {
      this.store.updateRun(runId, { executionEnded: true });
      this.g.runs.cancel(runId);
    } else this.finishRun(runId, 'cancelled');
  }

  async stopMember(member, status) {
    const { room_id: roomId, name, session_id: sessionId } = member;
    const turn = this.turns.get(sessionId);
    if (turn) {
      turn.stopping = true;
      try {
        if (!turn.turnId) await turn.started;
        if (this.turns.get(sessionId) !== turn) return;
        const agent = this.g.agents.get(member.backend);
        if (agent.interruptAndWait) await agent.interruptAndWait(sessionId, turn.turnId);
        else await agent.interrupt(sessionId, turn.turnId);
        if (this.turns.get(sessionId) !== turn) return;
      } catch (error) {
        turn.stopping = false;
        throw error;
      }
      this.clearTurn(sessionId, roomId, name);
    }
    this.bridge.revoke(roomId, name);
    this.setMemberState(roomId, name, 'stopped');
    this.finishRun(member.active_run_id, status);
    this.w.changed(roomId);
  }

  async pause(roomId) {
    const room = this.room(roomId);
    requireValue(['active', 'paused', 'verifying'].includes(room.state), 'room_inactive', '房间已结束。');
    this.db.atomic(() => this.setRoomState(room, 'paused', { state: 'paused' }));
    const members = this.members(roomId);
    this.stopQueued(roomId, members);
    this.w.changed(roomId);
    await Promise.all(members.filter(m => m.state === 'working').map(m => this.stopMember(m, 'interrupted')));
    return this.view(roomId);
  }

  resume(roomId) {
    const room = this.room(roomId);
    requireValue(room.state !== 'cancelled', 'room_cancelled', '房间已取消。');
    const breach = evaluateBudget(room.budget, this.roomUsage(roomId, 0), { phase: 'dispatch' });
    requireValue(!breach, 'budget_exceeded', `房间预算仍超限（${breach?.label}：${breach?.observed}/${breach?.limit}），请先在待决 Ask 中选择提高预算或结束房间。`, 409);
    this.db.atomic(() => {
      if (room.budgetState?.pausedByBudget) {
        this.sql.prepare('UPDATE wb_room2_rooms SET budget_state_json=NULL, updated_at=? WHERE id=?').run(Date.now(), roomId);
        closeOpenAsks(this.sql, roomId, { kind: 'budget', status: 'expired' });
      }
      this.setRoomState(room, 'active', { state: 'running', active: true }, 0);
      this.queueUnread(roomId);
    });
    this.w.changed(roomId);
    this.queue(roomId);
    return this.view(roomId);
  }

  completeByMember(roomId, callerName, { summary } = {}) {
    const caller = this.member(roomId, callerName);
    requireValue(caller && caller.state !== 'killed' && caller.role === 'coordinator',
      'forbidden', '只有主协调员可以标记房间完成。', 403);
    const busy = this.members(roomId).filter(m => m.name !== callerName && ['working', 'queued'].includes(m.state));
    requireValue(!busy.length, 'members_busy', `仍有成员正在执行（${busy.map(m => m.name).join('、')}），请等待完成或移除后再收口。`, 409);
    if (this.room(roomId).delivery.completionPolicy?.requireVerifier) {
      const verdict = this.sql.prepare(`SELECT 1 FROM wb_room2_messages msg
        JOIN wb_room2_members m ON m.room_id=msg.room_id AND m.name=msg.sender_name
        WHERE msg.room_id=? AND msg.sender_kind='member' AND msg.kind='verdict' AND m.role='verifier' LIMIT 1`).get(roomId);
      requireValue(verdict, 'verifier_required', '当前剧本要求独立验收员（verifier）发布 verdict 结论后才能收口。', 409);
    }
    this.markPostedInTurn(roomId, callerName);
    const view = this.complete(roomId, summary);
    return { roomId, state: view.room.state, summary: view.summary, lastSeq: view.room.lastSeq };
  }

  complete(roomId, summary) {
    validateText(summary);
    const cleanSummary = summary.trim();
    const room = this.room(roomId);
    requireValue(room.state !== 'cancelled', 'room_cancelled', '房间已取消。');
    if (room.state === 'completed') return this.view(roomId);
    const { delivery } = room;
    const members = this.members(roomId);
    const repos = (delivery.repoBaselines ?? []).map(({ repoRoot, head, dirty }) => {
      const diff = diffSummary(repoRoot, head);
      let dirtyAfter = null;
      if (!diff.indeterminate) {
        try { dirtyAfter = git(repoRoot, ['status', '--porcelain']) !== ''; } catch { dirtyAfter = null; }
      }
      return { repoRoot, ...diff, dirtyBefore: dirty, dirtyAfter };
    });
    const branches = members.filter(m => m.workspace_mode === 'worktree' && m.state !== 'killed')
      .map(m => worktreeSnapshot(room, m, false));
    const verdicts = this.sql.prepare(`SELECT msg.seq, msg.sender_name AS member, m.role, msg.body
      FROM wb_room2_messages msg LEFT JOIN wb_room2_members m
        ON msg.sender_kind='member' AND m.room_id=msg.room_id AND m.name=msg.sender_name
      WHERE msg.room_id=? AND msg.kind='verdict' ORDER BY msg.seq`).all(roomId);
    const handoffs = this.sql.prepare(`SELECT seq, sender_name AS member, body FROM wb_room2_messages
      WHERE room_id=? AND kind='handoff' ORDER BY seq DESC LIMIT 10`).all(roomId).reverse();
    const receipt = {
      revision: (delivery.receipt?.revision ?? 0) + 1, summary: cleanSummary, completedAt: Date.now(),
      playbookId: delivery.playbookId ?? null, repos, branches: [...branches, ...(delivery.worktreeSnapshots ?? [])],
      verdicts, handoffs
    };
    this.db.atomic(() => {
      closeOpenAsks(this.sql, roomId, { status: 'expired' });
      this.setRoomState(room, 'completed', { state: 'completed', active: false, summary: cleanSummary, receipt });
      this.insertMessage(roomId, {
        seq: this.lastMessage(roomId).seq + 1, senderKind: 'system', senderName: 'system', text: `房间已完成：${cleanSummary.slice(0, 500)}`, kind: 'notice', mentions: ['user']
      });
    });
    this.stopQueued(roomId, members);
    this.cleanupRoomHooks(roomId);
    this.recalledLessonsCache.delete(roomId);
    this.w.changed(roomId);
    if (this.w.memory?.retainDeliveryOutcome) this.w.track(this.w.memory.retainDeliveryOutcome(room.project, {
      deliveryId: roomId, title: room.title, stage: 'room', summary: cleanSummary,
      decisions: receipt.verdicts.map(v => `${v.member}: ${v.body}`)
    }));
    return this.view(roomId);
  }

  async cancel(roomId) {
    const room = this.room(roomId);
    requireValue(room.state !== 'completed', 'already_completed', '已完成的房间不能取消。');
    if (room.state !== 'cancelled') this.db.atomic(() => {
      closeOpenAsks(this.sql, roomId, { status: 'cancelled' });
      this.setRoomState(room, 'cancelled', {
        state: 'cancelled',
        active: false,
        ...(room.briefingState === 'briefing' ? { briefingState: 'cancelled' } : {})
      });
    });
    const members = this.members(roomId);
    this.stopQueued(roomId, members);
    this.cleanupRoomHooks(roomId);
    this.recalledLessonsCache.delete(roomId);
    this.w.changed(roomId);
    await Promise.all(members.filter(m => m.state === 'working').map(m => this.stopMember(m, 'cancelled')));
    return this.view(roomId);
  }

  stopQueued(roomId, members) {
    for (const member of members.filter(m => m.state === 'queued')) {
      this.setMemberState(roomId, member.name, 'stopped');
      this.stopDispatch(roomId, member.name);
    }
  }

  disconnected(backend) {
    if (this.w.closed) return;
    const members = this.sql.prepare("SELECT * FROM wb_room2_members WHERE backend=? AND state IN ('queued','working')").all(backend)
      .filter(m => canExecute(this.db.get('delivery', m.room_id)));
    for (const { room_id: roomId, name, session_id: sessionId } of members) {
      this.setMemberState(roomId, name, 'stopped');
      this.clearTurn(sessionId, roomId, name);
      this.bridge.revoke(roomId, name);
    }
    for (const member of members) {
      const { room_id: roomId, name } = member;
      this.stopDispatch(roomId, name);
      if (member.active_run_id) this.finishRun(member.active_run_id, 'failed');
      if (this.room(roomId).state !== 'cancelled') this.notice(roomId, `成员 ${name} 后端连接中断。`,
        [name === 'coordinator' ? 'user' : 'coordinator']);
      else this.w.changed(roomId);
    }
  }

  recover() {
    const rooms = this.sql.prepare("SELECT * FROM wb_room2_rooms WHERE state NOT IN ('completed','cancelled')").all()
      .filter(room => canExecute(this.db.get('delivery', room.id)));
    if (!rooms.length) return;
    const runs = this.store.runRecords().filter(run => run.executionMode === 'room/v2' && !run.executionEnded);
    for (const { id } of rooms) {
      const room = this.room(id), members = this.members(id);
      try { grantDirectory(this.config, room.project, room.directory); } catch { /* Missing directory surfaces when starting, not crashing gateway boot. */ }
      for (const member of members) {
        if (member.state !== 'killed' && member.workspace_mode === 'worktree') {
          try { grantRoom2Workspace(this.config, id, member.name, member.workspace_path); } catch { /* Missing worktree surfaces on next dispatch. */ }
        }
        if (['working', 'queued'].includes(member.state)) this.setMemberState(id, member.name, 'stopped');
      }
      for (const run of runs) if (run.workflowId === id) this.finishRun(run.id, 'interrupted');
      if (room.state === 'active') {
        this.queueUnread(id);
        this.queue(id);
      }
      this.w.changed(id);
    }
  }

  checkStalls() {
    if (!this.stallMs || this.w.closed) return;
    for (const { id } of this.sql.prepare("SELECT id FROM wb_room2_rooms WHERE state='active'").all()) {
      if (!canExecute(this.db.get('delivery', id))) continue;
      if (this.room(id).briefingState === 'briefing') continue;
      const members = this.members(id);
      if (members.find(m => m.name === 'coordinator')?.state !== 'idle') continue;
      if (!members.every(m => ['killed', 'idle', 'stopped'].includes(m.state))) continue;
      const last = this.lastMessage(id);
      if (Date.now() - last.created_at < this.stallMs) continue;
      const lastMentions = JSON.parse(last.mentions_json);
      if (last.sender_kind === 'system' && (last.body.startsWith(stallNoticePrefix) || lastMentions.includes('user'))) continue;
      if (last.sender_kind === 'member' && last.sender_name === 'coordinator' && lastMentions.includes('user')) continue;
      const lastStall = this.sql.prepare(
        "SELECT seq FROM wb_room2_messages WHERE room_id=? AND sender_kind='system' AND body LIKE ? ORDER BY seq DESC LIMIT 1"
      ).get(id, stallNoticePrefix + '%');
      if (lastStall) {
        const progressed = this.sql.prepare(
          "SELECT 1 FROM wb_room2_messages WHERE room_id=? AND seq>? AND (sender_kind='user' OR (sender_kind='member' AND sender_name<>'coordinator') OR (sender_kind='system' AND body NOT LIKE ?)) LIMIT 1"
        ).get(id, lastStall.seq, stallNoticePrefix + '%');
        if (!progressed) continue;
      }
      this.notice(id, stallNotice, ['coordinator'], { updateSummary: false });
    }
  }

  context(sessionId) {
    const rawMember = this.store.room2MemberBySession(sessionId);
    const member = this.hydrateMember(rawMember.room_id, rawMember);
    const { room_id: roomId, name: memberName } = member;
    const room = this.room(roomId);
    const turn = this.turns.get(sessionId);
    const active = !!turn && !turn.stopping && member.active_run_id === turn.runId;
    const context = {
      mode: 'write', active, runId: turn?.runId ?? null,
      coordinatorPolicy: room.coordinatorPolicy,
      coordinatorGate: payload => evaluateCoordinatorTool(payload, { role: member.role, policy: room.coordinatorPolicy }),
      ...(active && turn.preToolUse ? { preToolUse: turn.preToolUse } : {}),
      ...(active && turn.coordinatorHook ? { coordinatorHook: turn.coordinatorHook } : {}),
      acceptsRun: turnId => active && this.turns.get(sessionId) === turn && !turn.stopping && turn.turnId === turnId
    };
    if (!active) return context;
    if (member.backend === 'agy') return { ...context, mcpServers: [turn.bridgeServer] };
    turn.executor ??= createRoom2ToolExecutor(this, { roomId, memberName });
    if (member.backend === 'codex') return { ...context, ...turn.executor };
    const activeBackends = this.availableBackends();
    turn.mcpServer ??= createRoom2McpServer(turn.executor, buildRoom2Tools(activeBackends.length ? activeBackends : this.enabledBackends()));
    return { ...context, extraTools: ['mcp__room2__*'], mcpServers: { room2: { type: 'sdk', name: 'room2', instance: turn.mcpServer } } };
  }

  readMessages(roomId, afterSeq, limit) {
    return this.sql.prepare('SELECT * FROM wb_room2_messages WHERE room_id=? AND seq>? ORDER BY seq LIMIT ?')
      .all(roomId, afterSeq, limit).map(messageView);
  }

  listMessages(roomId, { afterSeq = 0, limit = 100 } = {}) {
    this.room(roomId);
    requireValue(Number.isSafeInteger(afterSeq) && afterSeq >= 0 && Number.isSafeInteger(limit) && limit >= 1 && limit <= 100,
      'invalid_pagination', '消息序号或条数无效。', 400);
    return this.readMessages(roomId, afterSeq, limit);
  }

  status(roomId) {
    const room = this.room(roomId);
    return {
      roomId, title: room.title, goal: room.goal, project: room.project, directory: room.directory, repoRoots: room.repoRoots,
      state: room.state, hopCount: room.hop_count, revision: room.revision, lastSeq: this.lastMessage(roomId).seq,
      budget: room.budget,
      usage: this.roomUsage(roomId, room.hop_count),
      budgetState: room.budgetState,
      coordinatorPolicy: room.coordinatorPolicy,
      confirmBriefing: room.confirmBriefing,
      briefingState: room.briefingState,
      briefingAskId: room.briefingAskId,
      pr: room.pr,
      asks: listAsks(this.sql, roomId),
      conflicts: listConflicts(this.sql, roomId),
      lessons: listLessons(this.sql, roomId),
      members: this.members(roomId).map(m => ({
        name: m.name, role: m.role, backend: m.backend, model: m.model, workspaceMode: m.workspace_mode,
        workspacePath: m.workspace_path, branch: m.branch, baseCommit: m.base_commit, state: m.state, lastReadSeq: m.last_read_seq, addedBy: m.added_by,
        activity: this.turns.get(m.session_id)?.activity ?? null
      }))
    };
  }

  view(roomId) {
    const { delivery } = this.room(roomId), room = this.status(roomId);
    const actions = room.state === 'active' ? ['pause', 'cancel'] : room.state === 'paused' ? ['continue', 'cancel'] : [];
    const labels = { pause: '暂停', continue: '继续', cancel: '取消任务' };
    const sessions = this.members(roomId).filter(m => m.session_id).map(m => ({
      id: m.name, sessionId: m.session_id, backend: m.backend, role: m.role, state: m.state
    }));
    return { ...delivery, phaseLabel: '小黑屋', room, members: room.members, sessions,
      asks: room.asks, conflicts: room.conflicts, lessons: room.lessons,
      budget: room.budget, usage: room.usage, budgetState: room.budgetState, coordinatorPolicy: room.coordinatorPolicy,
      confirmBriefing: room.confirmBriefing, briefingState: room.briefingState, briefingAskId: room.briefingAskId, pr: room.pr,
      messages: this.readMessages(roomId, Math.max(0, room.lastSeq - 100), 100),
      availableActions: actions.map(id => ({ id, label: labels[id], expectedRevision: delivery.revision })) };
  }

  close() {
    clearInterval(this.timer);
    for (const roomId of [...this.materializedHookRooms]) this.cleanupRoomHooks(roomId);
    this.recalledLessonsCache.clear();
    this.bridge.close();
  }
}
