import { spawn } from 'node:child_process';

export const EXTERNAL_AGENTS = ['codex', 'claude', 'agy'];

export function resolveSubagentProfile(spec = {}, config = {}) {
  let profile;
  if (spec.profile !== undefined) {
    const profiles = config?.subagentProfiles;
    if (!profiles || !Object.hasOwn(profiles, spec.profile)) throw new Error(`找不到子代理配置：${spec.profile}`);
    profile = profiles[spec.profile];
  }
  const resolved = { ...profile, ...Object.fromEntries(Object.entries(spec).filter(([, value]) => value !== undefined)) };
  return { ...resolved, agent: resolved.agent ?? 'darwin' };
}

export function createExternalAgentSession({ agent, cwd, mode = 'read', model, reasoningEffort, serviceTier, sessionId,
  bin, env = process.env, onEvent, spawnImpl = spawn }) {
  if (!EXTERNAL_AGENTS.includes(agent)) throw new Error(`不支持的外部子代理：${agent}`);
  let currentSessionId = sessionId || undefined;
  let lastText = '';
  let child = null;
  let disposed = false;

  const update = delta => onEvent?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } });
  const end = () => onEvent?.({ type: 'message_end', message: { role: 'assistant' } });
  const abort = () => child?.kill('SIGTERM');

  return {
    async prompt(text) {
      if (disposed) throw new Error('外部子代理会话已关闭。');
      if (child) throw new Error('外部子代理正在运行。');
      lastText = '';
      let args;
      if (agent === 'codex') {
        const common = ['--json', '--skip-git-repo-check', '--disable', 'hooks',
          ...(model ? ['-m', model] : []),
          ...(reasoningEffort ? ['-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`] : []),
          ...(serviceTier ? ['-c', `service_tier=${JSON.stringify(serviceTier)}`] : []),
        ];
        args = currentSessionId
          ? ['exec', 'resume', ...common, currentSessionId, '-']
          : ['exec', ...common, ...(mode === 'write' ? ['--dangerously-bypass-approvals-and-sandbox'] : ['-s', 'read-only']), '-C', cwd, '-'];
      } else {
        args = ['-p', '--output-format', 'stream-json',
          ...(agent === 'claude' ? ['--verbose'] : []),
          ...(currentSessionId ? ['--resume', currentSessionId] : []),
          ...(model ? ['--model', model] : []),
          ...(reasoningEffort ? ['--effort', reasoningEffort] : []),
          ...(mode === 'write' ? ['--dangerously-skip-permissions'] : [agent === 'claude' ? '--permission-mode' : '--mode', 'plan']),
        ];
      }

      let failure;
      let stderr = '';
      let inputError;
      let sentDelta = false;
      const append = delta => {
        lastText += delta;
        sentDelta = true;
        update(delta);
      };
      const parseLine = (line, newline = '') => {
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          if (agent === 'agy') append(line + newline);
          return;
        }
        if (!ev || typeof ev !== 'object') return;
        if (agent === 'codex') {
          if (ev.type === 'thread.started' && ev.thread_id) currentSessionId = ev.thread_id;
          if (ev.type === 'item.started' || ev.type === 'item.completed') {
            const { item } = ev;
            if (item?.type === 'command_execution') {
              onEvent?.({ type: ev.type === 'item.started' ? 'tool_execution_start' : 'tool_execution_end',
                toolCallId: item.id || 'cmd', toolName: 'bash', args: { command: item.command ?? '' },
                result: item.aggregated_output ?? '', isError: item.status === 'failed' });
            } else if (item?.type === 'agent_message' && typeof item.text === 'string') {
              lastText = item.text;
              update(item.text);
              end();
            }
          }
          if (ev.type === 'error' || ev.type === 'turn.failed') failure = ev.message || ev.error?.message || failure;
        } else if (agent === 'claude') {
          if (ev.session_id) currentSessionId = ev.session_id;
          if (ev.type === 'assistant') {
            for (const block of ev.message?.content ?? []) {
              if (block.type === 'tool_use') {
                onEvent?.({ type: 'tool_execution_start', toolCallId: block.id, toolName: block.name, args: block.input });
              } else if (block.type === 'text' && typeof block.text === 'string') {
                append(block.text);
              }
            }
          } else if (ev.type === 'result') {
            if (typeof ev.result === 'string' && ev.result) {
              lastText = ev.result;
              if (!sentDelta) update(ev.result);
            }
            end();
            if (ev.is_error) failure = ev.result || ev.errors?.join('\n') || ev.subtype;
          }
        } else {
          currentSessionId = ev.session_id ?? ev.conversation_id ?? ev.conversationId ?? currentSessionId;
          const delta = [ev.delta, ev.text, ev.result, ev.message?.content].find(value => typeof value === 'string');
          if (delta !== undefined) append(delta);
        }
      };

      const proc = child = spawnImpl(bin ?? agent, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
      const exit = new Promise((resolve, reject) => {
        proc.once('error', reject);
        proc.once('close', (code, signal) => resolve({ code, signal }));
      });
      proc.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
      proc.stdin.on('error', error => { inputError = error; });
      const read = async () => {
        let buffer = '';
        for await (const chunk of proc.stdout.setEncoding('utf8')) {
          const lines = (buffer + chunk).split('\n');
          buffer = lines.pop();
          for (const line of lines) parseLine(line.replace(/\r$/, ''), '\n');
        }
        if (buffer) parseLine(buffer);
      };
      try {
        proc.stdin.end(text);
        const [{ code, signal }] = await Promise.all([exit, read()]);
        if (agent === 'agy') end();
        if (code !== 0) {
          const detail = failure || stderr.trim();
          throw new Error(`${agent} 进程退出（${signal ?? code}）${detail ? `：${detail}` : ''}`);
        }
        if (inputError) throw inputError;
      } finally {
        child = null;
      }
    },
    abort,
    getLastAssistantText: () => lastText,
    get isStreaming() { return Boolean(child); },
    get sessionId() { return currentSessionId; },
    dispose() {
      disposed = true;
      abort();
    },
  };
}
