import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AGENT_IDS, agentLabel } from '../../src/agents/registry.mjs';
import { safeError } from '../../src/diagnostics.mjs';
import { evolutionReleases, releaseObservation, writeReleaseJson } from '../../src/evolution-release.mjs';
import { upcomingCronDates, validateTask } from '../../src/scheduler.mjs';
import { WorkbenchError, requireValue } from './errors.mjs';
import { agentCapabilities } from './agent-capabilities.mjs';

const BASE_TASK_FIELDS = ['name', 'description', 'agent', 'project', 'schedule', 'prompt', 'enabled', 'timeoutMinutes', 'missedPolicy', 'piProvider', 'piModel'];
const PRESERVED_JSON_FIELDS = ['mcpServers', 'tools', 'piModelFallbacks', 'requireMcpResult'];

function runReportText(store, runId) {
  const delivery = store?.deliveries?.(runId)?.find(d => d.kind === 'report');
  const text = typeof delivery?.payload?.text === 'string' ? delivery.payload.text.trim() : '';
  return text || null;
}

function taskView(store, task, records) {
  return {
    ...task,
    history: records.filter(r => r.taskId === task.id).slice(0, 10).map(r => {
      const reportText = runReportText(store, r.id);
      return {
        id: r.id,
        state: r.state,
        startedAt: r.startedAt,
        endedAt: r.endedAt ?? null,
        error: r.error ?? null,
        hasReport: Boolean(reportText),
        reportPreview: reportText ? reportText.slice(0, 160) : null,
      };
    }),
  };
}

function redactTaskSource(raw, gateway, taskDef) {
  const secrets = [];
  if (typeof gateway.config.appSecret === 'string' && gateway.config.appSecret) secrets.push(gateway.config.appSecret);
  for (const server of Object.values(taskDef.mcpServers ?? {})) {
    for (const value of Object.values(server?.headers ?? {})) {
      if (typeof value === 'string' && value) secrets.push(value);
    }
  }
  let text = raw;
  for (const secret of [...new Set(secrets)].sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(secret, '[REDACTED]');
  }
  return text.replace(
    /((?:["']?(?:[\w-]*(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password))["']?)\s*[:=]\s*)(["'`])((?:\\.|(?!\2)[^\\\r\n])*)\2/gi,
    (match, prefix, quote, inner) => {
      if (quote === '`' && inner.includes('${')) return match;
      if (/^process\.env\./.test(inner.trim())) return match;
      return `${prefix}${quote}[REDACTED]${quote}`;
    },
  );
}

function normalizeTaskPayload(raw, gateway, { allowId }) {
  requireValue(raw && typeof raw === 'object' && !Array.isArray(raw), 'invalid_request', '请提供有效的任务配置对象。', 400);
  const allowed = allowId ? ['id', ...BASE_TASK_FIELDS] : BASE_TASK_FIELDS;
  const unknown = Object.keys(raw).filter(k => !allowed.includes(k));
  requireValue(unknown.length === 0, 'invalid_request', `任务配置包含未知字段：${unknown.join(', ')}。`, 400);
  requireValue(typeof raw.prompt === 'string' && raw.prompt.trim().length > 0 && raw.prompt.length <= 20000, 'invalid_request', 'prompt 须为 1–20000 字符的非空字符串。', 400);

  const candidate = {
    agent: raw.agent,
    project: raw.project,
    schedule: raw.schedule,
    prompt: raw.prompt,
    enabled: raw.enabled === undefined ? true : raw.enabled,
    timeoutMinutes: raw.timeoutMinutes === undefined || raw.timeoutMinutes === null ? 30 : raw.timeoutMinutes,
    missedPolicy: raw.missedPolicy === undefined || raw.missedPolicy === null ? (gateway.config.taskMissedPolicy ?? 'skip') : raw.missedPolicy,
  };
  if (allowId) candidate.id = raw.id;

  for (const key of ['name', 'description']) {
    if (raw[key] !== undefined && raw[key] !== null) {
      requireValue(typeof raw[key] === 'string', 'invalid_request', `${key} 必须是字符串。`, 400);
      const trimmed = raw[key].trim();
      if (trimmed) candidate[key] = trimmed;
    }
  }
  for (const key of ['piProvider', 'piModel']) {
    if (raw[key] !== undefined && raw[key] !== null) {
      requireValue(typeof raw[key] === 'string', 'invalid_request', `${key} 必须是字符串。`, 400);
      const trimmed = raw[key].trim();
      if (candidate.agent === 'pi' && trimmed) candidate[key] = trimmed;
    }
  }

  try {
    validateTask(allowId ? candidate : { ...candidate, id: '__validate__' }, gateway.config);
  } catch (error) {
    throw new WorkbenchError('invalid_request', safeError(error), 400);
  }
  return candidate;
}

function writeAtomic(filePath, content, tmpPrefix = '') {
  const dir = dirname(filePath);
  const tmp = join(dir, `.${tmpPrefix ? `${tmpPrefix}.` : ''}${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(tmp, content, 'utf8');
  try {
    renameSync(tmp, filePath);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function tasksOverview(gateway) {
  const { scheduler } = gateway;
  const tasks = scheduler?.status() ?? [];
  const records = tasks.length ? gateway.store.runRecords() : [];
  return {
    available: Boolean(scheduler),
    agentCapabilities: agentCapabilities(gateway).backends,
    evolutionEnabled: Boolean(gateway.evolution),
    tasksDir: scheduler?.tasksDir ?? gateway.config.tasksDir ?? '',
    options: {
      projects: Object.keys(gateway.config.projects ?? {}),
      agents: AGENT_IDS.map(id => ({ id, label: agentLabel(id) })),
      defaults: {
        agent: gateway.config.defaultAgent ?? 'codex',
        missedPolicy: gateway.config.taskMissedPolicy ?? 'skip',
        timeoutMinutes: 30,
        piProvider: gateway.config.piProvider ?? null,
        piModel: gateway.config.piModel ?? null,
      },
    },
    tasks: tasks.map(task => taskView(gateway.store, task, records)),
  };
}

export function taskDetail(gateway, id) {
  const { scheduler } = gateway;
  requireValue(scheduler, 'scheduler_unavailable', '定时任务调度器未启用。', 503);
  requireValue(typeof id === 'string' && scheduler.tasks.has(id), 'not_found', '定时任务不存在。', 404);
  const taskDef = scheduler.tasks.get(id);
  const statusRow = scheduler.status().find(row => row.id === id);
  const records = gateway.store.runRecords().filter(r => r.taskId === id).slice(0, 10);
  const task = taskView(gateway.store, statusRow, records);
  let source = null;
  let sourceTruncated = false;
  if (taskDef.filePath && existsSync(taskDef.filePath)) {
    const rawBuf = readFileSync(taskDef.filePath);
    sourceTruncated = rawBuf.length > 65536;
    const rawText = (sourceTruncated ? rawBuf.subarray(0, 65536) : rawBuf).toString('utf8');
    source = redactTaskSource(rawText.toWellFormed(), gateway, taskDef);
  }
  const upcomingRuns = upcomingCronDates(taskDef.schedule, 5);
  const runs = records.map(r => ({
    id: r.id,
    state: r.state,
    startedAt: r.startedAt,
    endedAt: r.endedAt ?? null,
    error: r.error ?? null,
    model: r.model ?? null,
    report: runReportText(gateway.store, r.id),
  }));
  return { task, source, sourceTruncated, upcomingRuns, runs };
}

export async function taskAction(gateway, input) {
  const { scheduler } = gateway;
  requireValue(scheduler, 'scheduler_unavailable', '定时任务调度器未启用。', 503);
  const action = input?.action;
  requireValue(['validate', 'reload', 'run', 'pause', 'resume', 'stop', 'recover', 'preview_schedule', 'create', 'update', 'delete'].includes(action), 'invalid_action', '定时任务操作无效。', 400);
  if (action === 'validate') {
    const count = (await scheduler.definitions()).size;
    return { message: `任务校验成功：${count} 个。`, count, ...tasksOverview(gateway) };
  }
  if (action === 'reload') {
    const count = await scheduler.load();
    return { message: `任务重载成功：${count} 个。`, count, ...tasksOverview(gateway) };
  }
  if (action === 'preview_schedule') {
    try {
      const upcoming = upcomingCronDates(input?.schedule, input?.count ?? 5);
      return { valid: true, upcoming };
    } catch (error) {
      throw new WorkbenchError('invalid_request', safeError(error), 400);
    }
  }
  if (action === 'create') {
    const candidate = normalizeTaskPayload(input?.task, gateway, { allowId: true });
    const { id } = candidate;
    const jsonPath = join(scheduler.tasksDir, `${id}.json`);
    const mjsPath = join(scheduler.tasksDir, `${id}.mjs`);
    requireValue(!scheduler.tasks.has(id) && !existsSync(jsonPath) && !existsSync(mjsPath), 'task_exists', `任务 ID ${id} 已存在。`, 409);
    mkdirSync(scheduler.tasksDir, { recursive: true });
    writeAtomic(jsonPath, JSON.stringify(candidate, null, 2) + '\n', id);
    try {
      await scheduler.load();
    } catch (error) {
      rmSync(jsonPath, { force: true });
      throw new WorkbenchError('invalid_request', safeError(error), 400);
    }
    return { message: `定时任务 ${id} 已创建并生效。`, ...tasksOverview(gateway) };
  }

  const { id } = input;
  requireValue(typeof id === 'string' && scheduler.tasks.has(id), 'not_found', '定时任务不存在。', 404);
  if (action === 'update') {
    const existingTask = scheduler.tasks.get(id);
    requireValue(existingTask.sourceKind === 'json', 'script_task_readonly', '脚本任务（.mjs）在界面中仅支持只读查看，请直接编辑对应文件。', 409);
    requireValue(existingTask.filePath && existsSync(existingTask.filePath), 'not_found', '定时任务文件不存在。', 404);
    const normalized = normalizeTaskPayload(input?.task, gateway, { allowId: false });
    const previousRaw = readFileSync(existingTask.filePath, 'utf8');
    const existingObj = JSON.parse(previousRaw);
    const merged = {};
    for (const key of PRESERVED_JSON_FIELDS) {
      if (Object.hasOwn(existingObj, key)) merged[key] = existingObj[key];
    }
    if (normalized.agent !== 'pi') {
      delete merged.piModelFallbacks;
      delete merged.requireMcpResult;
    }
    if (!['pi', 'claude'].includes(normalized.agent)) {
      delete merged.mcpServers;
      delete merged.tools;
    }
    Object.assign(merged, normalized, { id });
    try {
      validateTask(merged, gateway.config);
    } catch (error) {
      throw new WorkbenchError('invalid_request', safeError(error), 400);
    }
    writeAtomic(existingTask.filePath, JSON.stringify(merged, null, 2) + '\n', id);
    try {
      await scheduler.load();
    } catch (error) {
      writeAtomic(existingTask.filePath, previousRaw, id);
      throw new WorkbenchError('invalid_request', safeError(error), 400);
    }
    if (merged.enabled === true && scheduler.state[id]?.paused === true) {
      scheduler.pause(id, false);
    }
    return { message: `定时任务 ${id} 已更新并生效。`, ...tasksOverview(gateway) };
  }
  if (action === 'delete') {
    const existingTask = scheduler.tasks.get(id);
    requireValue(existingTask.sourceKind === 'json', 'script_task_readonly', '脚本任务（.mjs）在界面中仅支持只读查看，请直接编辑对应文件。', 409);
    requireValue(existingTask.filePath && existsSync(existingTask.filePath), 'not_found', '定时任务文件不存在。', 404);
    requireValue(!scheduler.running.has(id) && !scheduler.current.has(id) && scheduler.state[id]?.lastStatus !== 'unknown', 'task_busy', '任务正在运行或状态待核实，请先停止或核实恢复后再删除。', 409);
    const previousRaw = readFileSync(existingTask.filePath, 'utf8');
    rmSync(existingTask.filePath);
    try {
      await scheduler.load();
    } catch (error) {
      writeAtomic(existingTask.filePath, previousRaw, id);
      throw new WorkbenchError('invalid_request', safeError(error), 400);
    }
    return { message: `定时任务 ${id} 已删除。`, ...tasksOverview(gateway) };
  }

  let message;
  if (action === 'run') {
    void scheduler.runNow(id).catch(err => gateway.log(`定时任务 ${id} 未执行：${safeError(err)}`));
    message = `已触发定时任务 ${id} 立即执行。`;
  } else if (action === 'pause' || action === 'resume') {
    scheduler.pause(id, action === 'pause');
    message = `任务 ${id} 已${action === 'pause' ? '暂停' : '恢复排程'}。`;
  } else {
    message = action === 'stop' ? await scheduler.stop(id) : await scheduler.recover(id);
  }
  return { message, ...tasksOverview(gateway) };
}

export function evolutionOverview(gateway) {
  const evo = gateway.evolution;
  return {
    enabled: evo.settings.enabled,
    paused: evo.paused(),
    executor: evo.settings.executor,
    reviewer: evo.settings.reviewer,
    summary: evo.summary(),
    targets: Object.entries(evo.settings.targets).map(([name, t]) => ({ name, project: t.project, root: t.root })),
    records: evo.records().slice(-30).reverse().map(r => ({
      id: r.id, type: r.type, kind: r.kind ?? null, project: r.project ?? null, title: r.title ?? '',
      requirement: r.requirement ?? '', state: r.state, commit: r.commit ?? null, error: r.error ?? null,
      hasRequest: Boolean(r.requestPath), maintenanceReleased: Boolean(r.maintenanceReleased),
      createdAt: r.createdAt, updatedAt: r.updatedAt ?? r.createdAt, installedAt: r.installedAt ?? null,
    })),
  };
}

export async function evolutionAction(gateway, input) {
  const evo = gateway.evolution;
  const action = input?.action;
  requireValue(['pause', 'resume', 'run', 'recover', 'release', 'retry'].includes(action), 'invalid_action', '自迭代操作无效。', 400);
  let message;
  try {
    if (action === 'pause' || action === 'resume') {
      writeReleaseJson(join(evolutionReleases(gateway.config), 'control.json'), { paused: action === 'pause' });
      message = action === 'pause' ? '自迭代已暂停。' : '自迭代已恢复。';
    } else if (action === 'run') {
      const { target, requirement, title } = input;
      requireValue(typeof target === 'string' && Object.hasOwn(evo.settings.targets, target), 'invalid_request', '未配置该自迭代目标。', 400);
      requireValue(typeof requirement === 'string' && requirement.trim() && requirement.length <= 4000, 'invalid_request', '改进需求须非空且不超过 4000 字符。', 400);
      requireValue(title === undefined || (typeof title === 'string' && title.length <= 120), 'invalid_request', '标题须为不超过 120 字符的字符串。', 400);
      const row = evo.enqueue({ target, key: 'manual-' + randomUUID(), title: title?.trim() || requirement.trim().slice(0, 60), requirement: requirement.trim(), evidence: '工作台发起' });
      message = `已提交自迭代任务 ${row.id}。`;
    } else {
      const { id } = input;
      requireValue(typeof id === 'string' && id, 'invalid_request', '需指定自迭代记录。', 400);
      let row;
      try { row = evo.row(id); }
      catch (error) { throw new WorkbenchError('not_found', safeError(error), 404); }

      if (action === 'recover') {
        if (row.requestPath) await evo.completeInstallation(row);
        else await evo.recoverNative(row);
        message = `已核实自迭代记录 ${id}。`;
      } else if (action === 'release') {
        requireValue(row.kind === 'god' && row.requestPath && ['installing', 'unknown'].includes(row.state), 'evolution_conflict', '该记录不需要解除自更新维护。', 409);
        requireValue(releaseObservation(gateway.config, row.id).alive === false, 'evolution_conflict', '安装进程组仍存活或结束未确认，不能解除维护。', 409);
        evo.change(id, { state: 'unknown', maintenanceReleased: true, error: '本人已在安装进程结束后解除聊天维护；更新结果仍未知，未重放安装。' });
        evo.syncMaintenance();
        gateway.runs.drain();
        message = `已解除自更新维护 ${id}，安装结果仍未知。`;
      } else {
        requireValue(row.type === 'candidate' && ['blocked', 'failed'].includes(row.state) &&
          !(row.collaborationId && gateway.collaborations.outstanding(row.collaborationId).length), 'evolution_conflict', '请先核实原运行和安装已结束，再重新实现。', 409);
        const next = evo.enqueue({ target: row.kind, key: 'retry-' + randomUUID(), title: row.title, requirement: row.requirement, evidence: '本人明确重新实现已结束的改进；前次结果：' + (row.error ?? row.state) });
        evo.change(next.id, { retryOf: row.id });
        message = `已重新提交自迭代任务 ${next.id}。`;
      }
    }
  } catch (error) {
    if (error instanceof WorkbenchError) throw error;
    throw new WorkbenchError('evolution_conflict', safeError(error), 409);
  }

  if (['resume', 'run', 'retry'].includes(action)) evo.track(evo.tick()).catch(error => gateway.diagnostic('evolution.tick_failed', {}, error));
  return { message, ...evolutionOverview(gateway) };
}

export function bugWatchOverview(gateway, { watchId } = {}) {
  const { bugWatch } = gateway;
  return {
    available: Boolean(bugWatch),
    meeglePreference: gateway.workflow?.catalog?.preferences?.() ?? null,
    projectTargets: Object.fromEntries((gateway.workflow?.projects?.() ?? []).map(p => [p.id, {
      releaseTargets: p.releaseTargets ?? [], environments: p.environments ?? [],
    }])),
    agentCapabilities: agentCapabilities(gateway).backends,
    evolutionEnabled: Boolean(gateway.evolution),
    projects: Object.keys(gateway.config?.projects ?? {}),
    agents: ['codex', 'claude', 'pi', 'agy'],
    defaultKnowledgeBaseDir: join(gateway.config.stateDir, 'knowledge'),
    watches: bugWatch ? bugWatch.listWatches().map(watch => ({
      ...watch, resolvedKnowledgeRoot: bugWatch.knowledgeBase.resolveRoot(watch),
    })) : [],
    runs: bugWatch ? bugWatch.listRuns(watchId)
      .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))
      .slice(0, 100)
      .map(run => ({
        id: run.id, watchId: run.watchId, workItemId: run.workItemId, bugTitle: run.bugTitle,
        workItemUrl: run.workItemUrl, state: run.state, interruptedState: run.interruptedState,
        e2eMode: run.e2eMode, fixAttempt: run.fixAttempt, error: run.error, rootCause: run.rootCause,
        resolution: run.resolution, alreadyFixed: run.alreadyFixed, closeResult: run.closeResult,
        writebackState: run.writebackState, createdAt: run.createdAt, updatedAt: run.updatedAt,
        targetBranch: run.watch?.git?.targetBranch, watchName: run.watch?.name, projectId: run.watch?.projectId,
      })) : [],
  };
}

function bugWatchRunView(run) {
  if (!run) return run;
  return {
    ...run,
    targetBranch: run.targetBranch ?? run.watch?.git?.targetBranch,
    watchName: run.watchName ?? run.watch?.name,
    projectId: run.projectId ?? run.watch?.projectId,
  };
}

export function bugWatchRunDetail(gateway, id) {
  const { bugWatch } = gateway;
  requireValue(bugWatch, 'bug_watch_unavailable', '缺陷哨兵未启用。', 503);
  const run = bugWatch.getRun(id);
  requireValue(run, 'bug_watch_run_missing', 'BugWatch 运行不存在。', 404);
  return { run: bugWatchRunView(run) };
}

export async function bugWatchKnowledge(gateway, watchId, relativePath) {
  const { bugWatch } = gateway;
  requireValue(bugWatch, 'bug_watch_unavailable', '缺陷哨兵未启用。', 503);
  const watch = bugWatch.getWatch(watchId);
  requireValue(watch, 'bug_watch_missing', 'BugWatch 规则不存在。', 404);
  const root = bugWatch.knowledgeBase.resolveRoot(watch);
  if (relativePath) {
    try { return { root, file: await bugWatch.readKnowledgeFile(watchId, relativePath) }; }
    catch (error) {
      if (error instanceof WorkbenchError) throw error;
      if (error?.code === 'ENOENT') throw new WorkbenchError('knowledge_not_found', '知识库文件不存在。', 404);
      throw new WorkbenchError('invalid_path', error?.message || '知识库文件路径无效。', 400);
    }
  }
  return { root, files: await bugWatch.listKnowledgeFiles(watchId) };
}

export async function bugWatchAction(gateway, body) {
  const { bugWatch } = gateway;
  requireValue(bugWatch, 'bug_watch_unavailable', '缺陷哨兵未启用。', 503);
  const { action, id } = body;
  switch (action) {
    case 'save_watch': {
      const watch = bugWatch.saveWatch(body.watch);
      return { watch: { ...watch, resolvedKnowledgeRoot: bugWatch.knowledgeBase.resolveRoot(watch) }, message: '已保存缺陷哨兵规则。' };
    }
    case 'delete_watch': {
      requireValue(typeof id === 'string' && id, 'invalid_request', '需指定缺陷哨兵规则。', 400);
      requireValue(bugWatch.deleteWatch(id), 'bug_watch_missing', 'BugWatch 规则不存在。', 404);
      return { deleted: true, id, message: '已删除缺陷哨兵规则。' };
    }
    case 'toggle_watch': {
      requireValue(typeof id === 'string' && id, 'invalid_request', '需指定缺陷哨兵规则。', 400);
      const watch = bugWatch.toggleWatch(id, body.enabled);
      return { watch, message: watch.enabled ? '已启用缺陷哨兵。' : '已暂停缺陷哨兵。' };
    }
    case 'poll_watch': {
      requireValue(typeof id === 'string' && id, 'invalid_request', '需指定缺陷哨兵规则。', 400);
      const result = await bugWatch.pollWatch(id);
      return { ...result, message: `巡检完成：发现 ${result.detected} 条缺陷，新建 ${result.createdRunIds.length} 条修复任务。` };
    }
    case 'retry_run': {
      const run = await bugWatch.retryRun(id);
      return { run: bugWatchRunView(run), message: '已重新发起缺陷修复任务。' };
    }
    case 'cancel_run': {
      const run = await bugWatch.cancelRun(id);
      return { run: bugWatchRunView(run), message: '已取消缺陷修复任务。' };
    }
    case 'inspect_run': {
      const run = await bugWatch.inspectRun(id);
      return { run: bugWatchRunView(run), message: '已完成远端状态核实。' };
    }
    case 'preview_writeback': {
      const preview = await bugWatch.previewWriteback(id, { comment: body.comment, targetState: body.targetState });
      return { preview, run: bugWatchRunView(bugWatch.getRun(id)), message: '已生成 Meegle 回写预览。' };
    }
    case 'confirm_writeback': {
      const result = await bugWatch.confirmWriteback(id, body.preview);
      return { result, run: bugWatchRunView(bugWatch.getRun(id)), message: '已完成 Meegle 回写确认。' };
    }
    default: throw new WorkbenchError('invalid_action', '不支持的缺陷哨兵操作。', 400);
  }
}
