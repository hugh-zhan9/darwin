import { randomUUID } from 'node:crypto';
import { WorkbenchError, requireValue } from '../god-core/errors.mjs';
import { canExecute } from '../god-core/runtime-compat.mjs';
import { askView } from './room2/asks.mjs';

export const INBOX_SOURCES = Object.freeze([
  'room2_ask',
  'delivery_question',
  'delivery_approval',
  'release_approval'
]);

export const INBOX_STATUS_FILTERS = Object.freeze(['open', 'all']);

function mapAskStatus(status) {
  if (status === 'open') return 'open';
  if (status === 'answered') return 'resolved';
  if (status === 'cancelled') return 'cancelled';
  return 'expired';
}

function mapReleaseStatus(state) {
  if (state === 'verified') return 'resolved';
  if (state === 'cancelled') return 'cancelled';
  if (state === 'failed') return 'expired';
  return 'open';
}

function formatDeliveryQuestionsDetail(delivery) {
  const questions = Array.isArray(delivery.questions) ? delivery.questions : [];
  if (!questions.length) return delivery.summary || '交付等待人工补充决定。';
  return questions.map((q, index) => {
    if (typeof q === 'string') return `${index + 1}. ${q}`;
    const text = q?.text ?? q?.question ?? '';
    const opts = Array.isArray(q?.options) && q.options.length ? `（可选：${q.options.join(' / ')}）` : '';
    return `${index + 1}. ${text}${opts}`;
  }).join('\n');
}

function extractQuestionOptions(delivery) {
  const questions = Array.isArray(delivery.questions) ? delivery.questions : [];
  if (questions.length === 1 && Array.isArray(questions[0]?.options) && questions[0].options.length) {
    const seen = new Set();
    const out = [];
    for (const raw of questions[0].options) {
      const label = typeof raw === 'string' ? raw.trim() : '';
      if (!label || seen.has(label)) continue;
      seen.add(label);
      out.push({ id: label, label });
    }
    return out;
  }
  return [];
}

function formatReleaseStepsDetail(release) {
  const steps = Array.isArray(release.steps) ? release.steps : [];
  if (!steps.length) return '待确认发布';
  return steps.map((step, i) => {
    const env = step.target?.environment ?? step.environmentId ?? `step-${i + 1}`;
    const job = step.target?.job ? `/${step.target.job}` : '';
    const commit = step.commit ? ` (${step.commit.slice(0, 8)})` : '';
    const change = step.changeContent ? ` — ${step.changeContent.slice(0, 200)}` : '';
    return `${env}${job}${commit}${change}`;
  }).join('\n');
}

function collectRoom2Asks(workflow, statusFilter) {
  const sql = workflow.g?.store?.db;
  if (!sql) return [];
  const rows = statusFilter === 'open'
    ? sql.prepare(`SELECT a.*, r.project AS room_project, r.title AS room_title
        FROM wb_room2_asks a
        LEFT JOIN wb_room2_rooms r ON r.id = a.room_id
        WHERE a.status = 'open'
        ORDER BY a.created_at DESC, a.rowid DESC`).all()
    : sql.prepare(`SELECT a.*, r.project AS room_project, r.title AS room_title
        FROM wb_room2_asks a
        LEFT JOIN wb_room2_rooms r ON r.id = a.room_id
        ORDER BY a.created_at DESC, a.rowid DESC`).all();

  return rows.map(row => {
    const ask = askView(row);
    const delivery = workflow.db.get('delivery', row.room_id);
    const project = row.room_project ?? delivery?.project ?? '';
    return {
      id: `room2_ask:${row.room_id}:${ask.askId}`,
      source: 'room2_ask',
      deliveryId: row.room_id,
      project,
      title: ask.title,
      detail: ask.detail,
      kind: ask.kind,
      version: ask.version,
      status: mapAskStatus(ask.status),
      options: ask.options,
      createdAt: ask.createdAt,
      meta: {
        askId: ask.askId,
        roomId: row.room_id,
        roomTitle: row.room_title ?? delivery?.title ?? '',
        from: ask.from,
        allowCustom: ask.meta?.allowCustom ?? false,
        askMeta: ask.meta,
        answer: ask.answer,
        answeredBy: ask.answeredBy,
        answeredAt: ask.answeredAt,
        rawStatus: ask.status
      }
    };
  });
}

function collectDeliveryDecisions(workflow, statusFilter) {
  const items = [];
  const deliveries = workflow.db.all('delivery');

  for (const d of deliveries) {
    if (!canExecute(d) || d.executionMode === 'room/v2' || d.executionMode === 'room/v1') continue;

    // 1. Live native question waiting on user input.
    if (d.nativeQuestion && workflow.requests?.has(d.nativeQuestion.token)) {
      const questions = Array.isArray(d.nativeQuestion.questions) ? d.nativeQuestion.questions : [];
      items.push({
        id: `delivery_native_question:${d.id}:${d.nativeQuestion.token}`,
        source: 'delivery_question',
        deliveryId: d.id,
        project: d.project,
        title: `${d.title} · 待回答问题`,
        detail: questions.map(q => q.question ?? q.text ?? '').filter(Boolean).join('\n') || 'Agent 等待回答问题。',
        kind: 'native_question',
        version: d.revision,
        status: 'open',
        options: [],
        createdAt: d.updatedAt ?? d.createdAt ?? 0,
        meta: {
          token: d.nativeQuestion.token,
          stage: d.stage,
          questions,
          allowCustom: true
        }
      });
    }

    // 2. Design approval gate (`approvalReady === true` in `needs_decision`).
    if (d.state === 'needs_decision' && d.approvalReady === true && !d.activeAttemptId) {
      items.push({
        id: `delivery_approval:${d.id}`,
        source: 'delivery_approval',
        deliveryId: d.id,
        project: d.project,
        title: `${d.title} · 确认方案并开始开发`,
        detail: d.summary || '设计方案已准备完成，请选择确认进入开发或退回修改方案。',
        kind: 'approval',
        version: d.revision,
        status: 'open',
        options: [
          { id: 'approve', label: '确认范围并开始开发', description: '批准当前设计方案并进入开发阶段。' },
          { id: 'revise', label: '修改方案', description: '退回设计阶段并根据意见调整方案。' }
        ],
        createdAt: d.updatedAt ?? d.createdAt ?? 0,
        meta: {
          stage: d.stage,
          approvalReady: true,
          allowCustom: false
        }
      });
    } else if (d.state === 'needs_decision' && !d.activeAttemptId) {
      // 3. Ordinary delivery waiting on structured `questions` / pending decision.
      items.push({
        id: `delivery_question:${d.id}`,
        source: 'delivery_question',
        deliveryId: d.id,
        project: d.project,
        title: `${d.title} · 待补充决定`,
        detail: formatDeliveryQuestionsDetail(d),
        kind: 'question',
        version: d.revision,
        status: 'open',
        options: extractQuestionOptions(d),
        createdAt: d.updatedAt ?? d.createdAt ?? 0,
        meta: {
          stage: d.stage,
          questions: Array.isArray(d.questions) ? d.questions : [],
          allowCustom: true
        }
      });
    }

    // 4. Historical recorded decisions (only returned when status=all).
    if (statusFilter === 'all' && Array.isArray(d.decisions) && d.decisions.length) {
      d.decisions.forEach((decision, index) => {
        const isApproval = Boolean(decision.implementationAuthorized);
        items.push({
          id: `delivery_decision:${d.id}:${index}`,
          source: isApproval ? 'delivery_approval' : 'delivery_question',
          deliveryId: d.id,
          project: d.project,
          title: `${d.title} · ${isApproval ? '已确认方案' : '已补充决定'}`,
          detail: decision.text ?? '',
          kind: isApproval ? 'approval' : (decision.kind ?? 'question'),
          version: d.revision,
          status: 'resolved',
          options: [],
          createdAt: decision.at ?? d.updatedAt ?? d.createdAt ?? 0,
          meta: {
            stage: decision.stage ?? d.stage,
            decisionIndex: index,
            implementationAuthorized: isApproval
          }
        });
      });
    }
  }

  return items;
}

function collectReleaseApprovals(workflow, statusFilter) {
  const items = [];
  const releases = workflow.db.all('release').filter(r => r.kind === 'deploy');

  for (const r of releases) {
    const d = workflow.db.get('delivery', r.deliveryId);
    if (d && !canExecute(d)) continue;
    const project = d?.project ?? '';
    const deliveryTitle = d?.title ?? r.deliveryId;

    if (r.state === 'prepared') {
      items.push({
        id: `release_approval:${r.id}:confirm`,
        source: 'release_approval',
        deliveryId: r.deliveryId,
        project,
        title: `${deliveryTitle} · 确认发布`,
        detail: formatReleaseStepsDetail(r),
        kind: 'release_confirm',
        version: r.revision,
        status: 'open',
        options: [
          { id: 'confirm', label: '确认发布', description: '按当前已验证快照执行发布。' },
          { id: 'cancel', label: '取消发布预览', description: '取消本次发布预览，不触发部署。' }
        ],
        createdAt: r.createdAt ?? 0,
        meta: {
          releaseId: r.id,
          payloadHash: r.payloadHash,
          state: r.state,
          stepsCount: Array.isArray(r.steps) ? r.steps.length : 0
        }
      });
      continue;
    }

    if (r.state === 'approval_required') {
      const steps = Array.isArray(r.steps) ? r.steps : [];
      steps.forEach((step, index) => {
        if (step.state !== 'approval_required' || step.executionRequested) return;
        const targetLabel = `${step.target?.environment ?? step.environmentId ?? `step-${index + 1}`}${step.target?.job ? '/' + step.target.job : ''}`;
        items.push({
          id: `release_approval:${r.id}:step:${index}`,
          source: 'release_approval',
          deliveryId: r.deliveryId,
          project,
          title: `${deliveryTitle} · 执行已审批发布 (${targetLabel})`,
          detail: [
            step.approval?.canExecute ? '平台审批已通过，待人工确认触发执行。' : '发布等待平台审批完成。',
            step.changeContent ? `变更内容：${step.changeContent.slice(0, 300)}` : null
          ].filter(Boolean).join('\n'),
          kind: 'release_step_approval',
          version: r.revision,
          status: 'open',
          options: [
            { id: 'execute', label: '确认执行已审批发布', description: `执行 ${targetLabel} 已通过审批的发布步骤。` }
          ],
          createdAt: r.updatedAt ?? r.createdAt ?? 0,
          meta: {
            releaseId: r.id,
            stepIndex: index,
            requestId: step.approval?.request?.requestId ?? step.requestId ?? null,
            canExecute: step.approval?.canExecute ?? null,
            state: r.state
          }
        });
      });
      continue;
    }

    if (statusFilter === 'all' && ['verified', 'cancelled', 'failed'].includes(r.state)) {
      items.push({
        id: `release_approval:${r.id}:history`,
        source: 'release_approval',
        deliveryId: r.deliveryId,
        project,
        title: `${deliveryTitle} · 发布记录 (${r.state})`,
        detail: formatReleaseStepsDetail(r),
        kind: 'release_confirm',
        version: r.revision,
        status: mapReleaseStatus(r.state),
        options: [],
        createdAt: r.verifiedAt ?? r.updatedAt ?? r.createdAt ?? 0,
        meta: {
          releaseId: r.id,
          state: r.state
        }
      });
    }
  }

  return items;
}

/**
 * Pure read-only unified inbox aggregator across room2 asks, ordinary delivery
 * questions/native questions, delivery approvals, and release approvals.
 * Never modifies state or approves anything.
 */
export function listInbox(workflow, { status = 'open' } = {}) {
  requireValue(
    INBOX_STATUS_FILTERS.includes(status),
    'invalid_inbox_status',
    `无效的收件箱状态筛选：${status}（仅支持 open 或 all）。`,
    400
  );

  const all = [
    ...collectRoom2Asks(workflow, status),
    ...collectDeliveryDecisions(workflow, status),
    ...collectReleaseApprovals(workflow, status)
  ];

  const items = (status === 'open' ? all.filter(item => item.status === 'open') : all)
    .sort((a, b) => (b.createdAt - a.createdAt) || a.id.localeCompare(b.id));

  const bySource = {
    room2_ask: 0,
    delivery_question: 0,
    delivery_approval: 0,
    release_approval: 0
  };
  let open = 0;
  for (const item of items) {
    if (Object.hasOwn(bySource, item.source)) bySource[item.source] += 1;
    if (item.status === 'open') open += 1;
  }

  return {
    items,
    counts: {
      total: items.length,
      open,
      bySource
    }
  };
}

/**
 * Validates exact `expectedVersion` and delegates strictly to the owning
 * CAS handler — never bypassing original ownership, actor, or version checks.
 */
export async function decideInboxItem(workflow, itemId, body = {}, { actorKind = 'user' } = {}) {
  requireValue(
    actorKind === 'user',
    'inbox_decide_forbidden',
    '只有人工操作者可以处理收件箱待决事项。',
    403
  );
  requireValue(
    typeof itemId === 'string' && itemId.trim().length > 0 && itemId.length <= 300 && !itemId.includes('\0'),
    'invalid_inbox_id',
    '收件箱条目 ID 无效。',
    400
  );
  requireValue(
    body && typeof body === 'object' && !Array.isArray(body),
    'invalid_body',
    '决策请求体必须为对象。',
    400
  );

  const expectedVersion = body.expectedVersion ?? body.expectedRevision;
  requireValue(
    Number.isSafeInteger(expectedVersion) && expectedVersion >= 0,
    'invalid_version',
    '必须提供有效的 expectedVersion。',
    400
  );

  const cleanId = itemId.trim();

  // 1. Room2 Ask -> delegates strictly to room2.answerAsk (version >= 1, 409 on stale, 403 on agent).
  const room2Match = /^room2_ask:([^:]+):([^:]+)$/.exec(cleanId);
  if (room2Match) {
    const [, roomId, askId] = room2Match;
    const { ask, view } = await workflow.room2.answerAsk(roomId, {
      askId,
      expectedVersion,
      choice: body.choice,
      text: body.text,
      raiseTo: body.raiseTo,
      budgetPatch: body.budgetPatch
    }, { actorKind });
    return {
      ok: true,
      id: cleanId,
      source: 'room2_ask',
      deliveryId: roomId,
      version: ask.version,
      ask,
      delivery: view
    };
  }

  // 2. Ordinary delivery nativeQuestion -> delegates strictly to workflow.answerNative.
  const nativeMatch = /^delivery_native_question:([^:]+):([^:]+)$/.exec(cleanId);
  if (nativeMatch) {
    const [, deliveryId, token] = nativeMatch;
    const delivery = workflow.db.get('delivery', deliveryId);
    requireValue(delivery && delivery.executionMode === undefined, 'inbox_item_not_found', '收件箱条目不存在。', 404);
    let answers = body.answers;
    if (answers === undefined) {
      const request = workflow.requests?.get(token);
      const textVal = typeof body.text === 'string' ? body.text.trim()
        : typeof body.note === 'string' ? body.note.trim()
          : typeof body.choice === 'string' ? body.choice.trim() : '';
      if (request && request.questions?.length === 1 && textVal) {
        answers = { [request.questions[0].id]: [textVal] };
      }
    }
    const view = await workflow.answerNative(deliveryId, expectedVersion, token, answers);
    return {
      ok: true,
      id: cleanId,
      source: 'delivery_question',
      deliveryId,
      version: view.revision,
      delivery: view
    };
  }

  // 3. Ordinary delivery pending question -> delegates strictly to workflow.decide.
  const questionMatch = /^delivery_question:([^:]+)$/.exec(cleanId);
  if (questionMatch) {
    const [, deliveryId] = questionMatch;
    const delivery = workflow.db.get('delivery', deliveryId);
    requireValue(delivery && delivery.executionMode === undefined, 'inbox_item_not_found', '收件箱条目不存在。', 404);
    const note = body.note ?? body.text ?? body.choice;
    requireValue(typeof note === 'string' && note.trim().length > 0, 'answer_required', '请明确本次决定内容。', 400);
    const view = await workflow.decide(deliveryId, {
      expectedRevision: expectedVersion,
      note,
      requestKey: typeof body.requestKey === 'string' && body.requestKey.trim() ? body.requestKey.trim() : randomUUID()
    });
    return {
      ok: true,
      id: cleanId,
      source: 'delivery_question',
      deliveryId,
      version: view.revision,
      delivery: view
    };
  }

  // 4. Ordinary delivery design approval -> delegates strictly to workflow.decide with approval flag.
  const approvalMatch = /^delivery_approval:([^:]+)$/.exec(cleanId);
  if (approvalMatch) {
    const [, deliveryId] = approvalMatch;
    const delivery = workflow.db.get('delivery', deliveryId);
    requireValue(delivery && delivery.executionMode === undefined, 'inbox_item_not_found', '收件箱条目不存在。', 404);
    const choice = typeof body.choice === 'string' ? body.choice.trim() : null;
    if (choice !== null) {
      requireValue(['approve', 'revise'].includes(choice), 'invalid_decision', `无效的审批选项：${choice}（仅支持 approve 或 revise）。`, 400);
    }
    const approveImplementation = choice === 'approve' || body.approveImplementation === true;
    const reviseDesign = choice === 'revise' || body.reviseDesign === true;
    requireValue(approveImplementation !== reviseDesign, 'invalid_decision', '请明确选择 approve（批准开发）或 revise（修改方案）。', 400);
    const rawNote = typeof body.note === 'string' ? body.note : typeof body.text === 'string' ? body.text : '';
    const note = rawNote.trim() || (approveImplementation ? '确认范围并开始开发' : '');
    requireValue(note.length > 0, 'answer_required', '退回修改方案时必须填写具体意见。', 400);
    requireValue(delivery.state === 'needs_decision' && delivery.approvalReady === true, 'stale_action', '该交付当前不在方案审批阶段。', 409);
    const view = await workflow.decide(deliveryId, {
      expectedRevision: expectedVersion,
      approveImplementation,
      reviseDesign,
      note,
      ...(body.autoRelease !== undefined ? { autoRelease: body.autoRelease } : {}),
      requestKey: typeof body.requestKey === 'string' && body.requestKey.trim() ? body.requestKey.trim() : randomUUID()
    });
    return {
      ok: true,
      id: cleanId,
      source: 'delivery_approval',
      deliveryId,
      version: view.revision,
      delivery: view
    };
  }

  // 5. Prepared release confirmation -> delegates strictly to workflow.releases.confirm (or CAS cancel).
  const releaseConfirmMatch = /^release_approval:([^:]+):confirm$/.exec(cleanId);
  if (releaseConfirmMatch) {
    const [, releaseId] = releaseConfirmMatch;
    const row = workflow.db.get('release', releaseId);
    requireValue(row && row.kind === 'deploy', 'inbox_item_not_found', '发布待决条目不存在。', 404);
    const choice = typeof body.choice === 'string' ? body.choice.trim() : '';
    requireValue(
      ['confirm', 'approve', 'cancel', 'reject'].includes(choice),
      'invalid_decision',
      '发布确认决策必须为 confirm 或 cancel。',
      400
    );
    requireValue(row.state === 'prepared' && row.revision === expectedVersion, 'stale_action', '发布预览状态或版本已变化。', 409);
    if (choice === 'confirm' || choice === 'approve') {
      const payloadHash = body.payloadHash !== undefined ? body.payloadHash : row.payloadHash;
      const release = await workflow.releases.confirm(releaseId, { expectedRevision: expectedVersion, payloadHash });
      return {
        ok: true,
        id: cleanId,
        source: 'release_approval',
        deliveryId: row.deliveryId,
        version: release.revision,
        release
      };
    }
    const cancelled = workflow.db.update('release', releaseId, expectedVersion, {
      state: 'cancelled',
      error: '用户已通过收件箱取消发布预览。'
    });
    workflow.changed(row.deliveryId);
    return {
      ok: true,
      id: cleanId,
      source: 'release_approval',
      deliveryId: row.deliveryId,
      version: cancelled.revision,
      release: cancelled
    };
  }

  // 6. Platform-approved release step execution -> delegates strictly to workflow.releases.executeApproval.
  const releaseStepMatch = /^release_approval:([^:]+):step:(\d+)$/.exec(cleanId);
  if (releaseStepMatch) {
    const [, releaseId, stepStr] = releaseStepMatch;
    const stepIndex = Number(stepStr);
    const row = workflow.db.get('release', releaseId);
    requireValue(row && row.kind === 'deploy' && Number.isSafeInteger(stepIndex) && row.steps?.[stepIndex], 'inbox_item_not_found', '发布审批步骤不存在。', 404);
    const choice = typeof body.choice === 'string' ? body.choice.trim() : '';
    requireValue(
      ['execute', 'approve', 'confirm'].includes(choice),
      'invalid_decision',
      '发布审批执行决策必须为 execute。',
      400
    );
    const release = await workflow.releases.executeApproval(releaseId, expectedVersion, stepIndex);
    return {
      ok: true,
      id: cleanId,
      source: 'release_approval',
      deliveryId: row.deliveryId,
      version: release.revision,
      release
    };
  }

  throw new WorkbenchError('inbox_item_not_found', '收件箱条目不存在。', 404);
}
