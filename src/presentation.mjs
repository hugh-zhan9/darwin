import { displayId } from './agents/identity.mjs';

export function sessionStatus(status) {
  switch (status?.type) {
    case 'notLoaded': return '未接入（历史已保存，恢复后可继续）';
    case 'idle': return '等待新任务（当前没有任务执行）';
    case 'active': {
      const flags = status.activeFlags ?? [];
      const waiting = [];
      if (flags.includes('waitingOnApproval')) waiting.push('等待你批准操作');
      if (flags.includes('waitingOnUserInput')) waiting.push('等待你回答问题');
      return waiting.join('；') || '正在执行任务';
    }
    case 'systemError': return '运行异常（当前无法正常处理任务）';
    default: return '状态暂不明确';
  }
}

export function turnStatus(status) {
  return { inProgress: '执行中', completed: '已完成', interrupted: '已停止', failed: '执行失败' }[status] ?? '结果暂不明确';
}

export function sessionEntry(thread, index) {
  // Preserve user/agent text verbatim; a title is never a runtime status.
  const name = thread.name?.trim();
  const preview = thread.preview?.trim();
  const summary = name ? `标题（原文）：${name.slice(0, 120)}` : preview ? `内容摘要（原文）：${preview.slice(0, 120)}` : '标题：暂无';
  return `${index + 1}. ${summary}\n会话状态：${sessionStatus(thread.status)}\n会话 ID：${displayId(thread.id)}`;
}

export function nextAction(thread, canSteer) {
  switch (thread.status?.type) {
    case 'notLoaded': return `继续此会话：/resume ${displayId(thread.id)}`;
    case 'idle': return '下一步：直接发送任务或问题，继续这个会话。';
    case 'active': {
      const flags = thread.status.activeFlags ?? [];
      if (flags.includes('waitingOnApproval') || flags.includes('waitingOnUserInput')) return '下一步：按上方审批或问题提示回复；需要停止时发送 /stop。';
      return canSteer ? '下一步：等待结果，或发送文字补充要求；/stop 可停止当前任务。' : '下一步：等待结果，或用 /stop 停止后再发送新要求。';
    }
    default: return '下一步：用 /status 再次确认状态；仍异常时检查本机服务。';
  }
}
