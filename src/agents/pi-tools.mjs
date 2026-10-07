import { QUERY_TOOL } from '../readonly.mjs';
import { FLUX_TOOL, FLUX_SKILL_TOOL } from '../flux.mjs';

// Explicit extension in the owned child. Tool execution stays in the host.
export default function toolsExtension(currentRun, tools = [QUERY_TOOL, FLUX_SKILL_TOOL, FLUX_TOOL]) { return function (pi) {
  const pending = new Map();
  const cancelAll = () => { for (const request of pending.values()) request.reject(new Error('网关工具连接已关闭。')); pending.clear(); };
  process.on('disconnect', cancelAll);
  process.on('message', message => {
    if (message?.type !== 'god_tool_result') return;
    const request = pending.get(message.id);
    if (!request || message.runId !== request.runId) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error));
    else request.resolve({ content: [{ type: 'text', text: JSON.stringify(message.result) }], details: {} });
  });
  for (const tool of tools) pi.registerTool({
    name: tool.name, label: tool.name, description: tool.description, parameters: tool.inputSchema,
    async execute(id, args, signal) {
      const runId = currentRun();
      if (!runId || !process.connected || signal?.aborted) throw new Error('网关工具连接不可用或调用已取消。');
      const abort = () => {
        pending.get(id)?.reject(new Error('工具已取消；外部结果请查询，不要重发。'));
        pending.delete(id);
        if (process.connected) process.send({ type: 'god_tool_cancel', id, runId });
      };
      signal?.addEventListener('abort', abort, { once: true });
      try {
        return await new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject, runId });
          process.send({ type: 'god_tool', id, runId, name: tool.name, args }, error => { if (error) { pending.delete(id); reject(new Error('网关工具连接失败。')); } });
        });
      } finally { signal?.removeEventListener('abort', abort); }
    },
  });
  pi.on('session_shutdown', cancelAll);
}; }
