import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { safeError } from '../../src/diagnostics.mjs';
import { evolutionReleases, releaseObservation, writeReleaseJson } from '../../src/evolution-release.mjs';
import { WorkbenchError, requireValue } from './errors.mjs';

export function tasksOverview(gateway) {
  const { scheduler } = gateway;
  const tasks = scheduler?.status() ?? [];
  const records = tasks.length ? gateway.store.runRecords() : [];
  return {
    available: Boolean(scheduler),
    tasksDir: scheduler?.tasksDir ?? gateway.config.tasksDir ?? '',
    tasks: tasks.map(task => ({
      ...task,
      history: records.filter(r => r.taskId === task.id).slice(0, 10).map(r => ({
        id: r.id, state: r.state, startedAt: r.startedAt, endedAt: r.endedAt ?? null, error: r.error ?? null,
      })),
    })),
  };
}

export async function taskAction(gateway, input) {
  const { scheduler } = gateway;
  requireValue(scheduler, 'scheduler_unavailable', '定时任务调度器未启用。', 503);
  const action = input?.action;
  requireValue(['validate', 'reload', 'run', 'pause', 'resume', 'stop', 'recover'].includes(action), 'invalid_action', '定时任务操作无效。', 400);
  if (action === 'validate') {
    const count = (await scheduler.definitions()).size;
    return { message: `任务校验成功：${count} 个。`, count, ...tasksOverview(gateway) };
  }
  if (action === 'reload') {
    const count = await scheduler.load();
    return { message: `任务重载成功：${count} 个。`, count, ...tasksOverview(gateway) };
  }

  const { id } = input;
  requireValue(typeof id === 'string' && scheduler.tasks.has(id), 'not_found', '定时任务不存在。', 404);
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
