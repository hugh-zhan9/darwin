import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parse as parseYaml } from 'yaml';
import { PiMcp } from './agents/pi-mcp.mjs';

export function loadDarwinSkills({ cwd, homeDir = homedir() }) {
  const skills = new Map();
  const bytes = Buffer.alloc(16 * 1024);
  for (const [scope, directory, folder] of [
    ['user', homeDir, '.agents'],
    ['user', homeDir, '.darwin'],
    ['project', cwd, '.agents'],
    ['project', cwd, '.darwin'],
  ]) {
    const root = resolve(directory, folder, 'skills');
    let entries;
    try { entries = readdirSync(root); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const entry of entries.sort()) {
      const path = join(root, entry, 'SKILL.md');
      let fd;
      try { fd = openSync(path, 'r'); }
      catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) continue; throw error; }
      let source;
      try {
        const length = readSync(fd, bytes);
        source = new TextDecoder().decode(bytes.subarray(0, length), { stream: length === bytes.length });
      } finally { closeSync(fd); }
      const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(source);
      let metadata = null;
      if (frontmatter?.index === 0) {
        try { metadata = parseYaml(frontmatter[1]); } catch { metadata = null; }
      }
      const body = frontmatter?.index === 0 ? source.slice(frontmatter[0].length) : source;
      const name = metadata?.name ?? entry;
      const description = metadata?.description ?? body.split(/\r?\n/).find(line => line.trim())?.trim() ?? '';
      skills.set(name, { name, description, path, body, scope });
    }
  }
  return [...skills.values()];
}

export function formatSkillsSystemPrompt(skills) {
  if (!skills.length) return '';
  return ['## Darwin skills', 'Use the relevant skill when it applies. Read its SKILL.md at the listed path before following its instructions.',
    ...skills.map(({ name, description, path }) => `- ${name}: ${String(description).replace(/\s+/g, ' ').trim()} (${path})`)].join('\n');
}

export function formatSkillsForDisplay(skills, query = '') {
  if (!skills.length) return '当前未发现可用技能（可放在 ~/.agents/skills 或 ~/.darwin/skills）。';
  const scopes = { project: '项目技能', user: '用户技能' };
  query = query.trim();
  if (query) {
    const keyword = query.toLowerCase();
    const exact = skills.find(({ name }) => String(name).toLowerCase() === keyword);
    if (exact) {
      const { name, scope, path, description, body } = exact;
      return `## 技能：${name}\n\n来源：${scopes[scope]}\n路径：${path}\n调用：/${name} <你的要求>（重名时可用 /skill ${name} <你的要求>）\n\n简介：${description}\n\n### 正文预览\n${[...body].slice(0, 600).join('')}`;
    }
    skills = skills.filter(({ name, description }) => [name, description].some(text => String(text).toLowerCase().includes(keyword)));
    if (!skills.length) return `未找到匹配「${query}」的技能。`;
  }

  const lines = [`已加载技能（共 ${skills.length} 个）· 直接输入 /<技能名> <要求> 调用，/skills <名称> 查看详情`];
  for (const [scope, heading] of Object.entries(scopes)) {
    const group = skills.filter(skill => skill.scope === scope);
    if (!group.length) continue;
    lines.push('', `### ${heading}`);
    for (const { name, description } of group) {
      const summary = [...String(description).replace(/\s+/g, ' ').trim()];
      lines.push(`- ${String(name).replace(/\s+/g, ' ').trim()} — ${summary.length > 48 ? summary.slice(0, 47).join('') + '…' : summary.join('')}`);
    }
  }
  return lines.join('\n');
}

export function expandSkillPrompt(skills, input, reserved = new Set()) {
  const trimmed = String(input ?? '').trim();
  if (!trimmed.startsWith('/')) return null;
  const [command, rest = ''] = trimmed.split(/\s+(.+)/s, 2);
  let target, userRequest;
  if (command === '/skill') {
    const [name = '', body = ''] = rest.trim().split(/\s+(.+)/s, 2);
    if (!name) return null;
    target = name;
    userRequest = body.trim();
  } else {
    if (reserved.has(command)) return null;
    target = command.slice(1);
    userRequest = rest.trim();
  }
  const lowered = target.toLowerCase();
  const skill = skills.find(({ name }) => String(name).toLowerCase() === lowered);
  if (!skill) return null;
  return {
    skill,
    prompt: [
      `请严格按照技能「${skill.name}」（${skill.path}）的说明执行本次任务。`,
      `<skill name="${skill.name}" path="${skill.path}">\n${skill.body.trim()}\n</skill>`,
      `用户请求：${userRequest || '请按该技能说明开始。'}`,
    ].join('\n\n'),
  };
}

export async function openDarwinMcp(config) {
  const servers = config?.mcpServers;
  const serverNames = servers && typeof servers === 'object' && !Array.isArray(servers) ? Object.keys(servers) : [];
  if (!serverNames.length) return { tools: [], close: async () => {}, serverNames };
  const allowed = Array.isArray(config.mcpTools) && config.mcpTools.length
    ? config.mcpTools : serverNames.map(name => `mcp__${name}__*`);
  try {
    const mcp = new PiMcp(servers, allowed);
    await mcp.open();
    const tools = mcp.definitions.map(({ name, description, inputSchema }) => ({
      name, label: name, description, parameters: inputSchema,
      async execute(_id, args, signal) {
        const { content, structuredContent, isError } = await mcp.call(name, args, signal);
        const blocks = content.map(block => block.type === 'text' || block.type === 'image'
          ? block : { type: 'text', text: JSON.stringify(block) });
        if (!blocks.length && structuredContent !== undefined) blocks.push({ type: 'text', text: JSON.stringify(structuredContent) });
        return { content: blocks, details: { structuredContent, isError } };
      },
    }));
    return { tools, close: () => mcp.close(), serverNames };
  } catch (error) {
    console.warn(`Darwin MCP 已停用：${error.message}`);
    return { tools: [], close: async () => {}, serverNames, error };
  }
}

const workbenchOffline = '本机 Darwin 工作台未运行，请先执行 `darwin start`';

const roomStateLabels = {
  active: '进行中', running: '进行中', ready: '就绪', paused: '已暂停',
  completed: '已完成', cancelled: '已取消', failed: '失败', interrupted: '已中断',
};
const roomKindLabels = { brief: '任务说明', handoff: '交接', verdict: '结论' };
const roomBackendLabels = { codex: 'Codex', claude: 'Claude', agy: 'AGY' };

export function roomStateLabel(state) {
  return roomStateLabels[state] ?? String(state ?? '未知');
}

export function isRoomFailureMessage(message) {
  if (!message || message.senderKind !== 'system') return false;
  const text = String(message.body ?? message.text ?? '');
  return /启动失败|执行结束（(?:failed|interrupted|unknown)|后端连接中断|执行连接失败/.test(text);
}

export function mentionsRoomUser(message) {
  return Array.isArray(message?.mentions) && message.mentions.includes('user');
}

function lookupRoomMember(members, name) {
  if (!members || !name) return null;
  if (members instanceof Map) return members.get(name) ?? null;
  if (Array.isArray(members)) return members.find(member => member?.name === name) ?? null;
  return null;
}

export function formatRoomMessage(message, members) {
  const seq = message?.seq != null ? `#${message.seq}` : '';
  const body = String(message?.body ?? message?.text ?? '').trim();
  const senderKind = message?.senderKind ?? (message?.author === 'user' ? 'user' : 'member');
  const rawName = String(message?.senderName ?? message?.author ?? '成员');
  const member = senderKind === 'member' ? lookupRoomMember(members, rawName) : null;
  const memberModel = member?.model && member.model !== 'default' ? member.model : '';
  const memberBackend = member?.backend ? (roomBackendLabels[member.backend] ?? member.backend) : '';
  const agentTag = [memberBackend, memberModel].filter(Boolean).join(' · ');
  const senderName = senderKind === 'user' ? '你'
    : senderKind === 'system' ? '系统'
    : agentTag ? `${rawName} (${agentTag})` : rawName;
  const kindTag = message?.kind === 'notice'
    ? (senderKind === 'system' ? '系统通知' : '进展同步')
    : (roomKindLabels[message?.kind] ?? '');
  const mentions = Array.isArray(message?.mentions) && message.mentions.length
    ? ` → ${message.mentions.map(name => name === 'user' ? '@你' : `@${name}`).join(' ')}`
    : '';
  const header = [seq, `[${[senderName, kindTag].filter(Boolean).join(' · ')}${mentions}]`].filter(Boolean).join(' ');
  const prefix = isRoomFailureMessage(message) ? '⚠ ' : '';
  if (!body) return `${prefix}${header}`;
  if (senderKind === 'system' && !body.includes('\n')) return `${prefix}${header} ${body}`;
  return `${prefix}${header}\n${body}`;
}

export function formatRoomStatus(room, messages = [], { url, deliveryId, delivery } = {}) {
  const title = room?.title ? `小黑屋：${room.title}` : '小黑屋状态';
  const state = room?.state ? `（${roomStateLabel(room.state)}）` : '';
  const members = Array.isArray(room?.members) && room.members.length
    ? room.members.map(member => {
      const model = member.model && member.model !== 'default' ? member.model : undefined;
      const detail = [member.backend, model, member.state, member.state === 'working' && member.activity?.label].filter(Boolean).join(' · ');
      return detail ? `${member.name} [${detail}]` : member.name;
    }).join('、')
    : '';
  const lines = [`### ${title}${state}`];
  if (members) lines.push(`成员：${members}`);
  if (delivery?.receipt) {
    const { repos, branches, verdicts } = delivery.receipt;
    let files = 0, ins = 0, del = 0;
    for (const repo of repos) {
      files += repo.filesChanged;
      ins += repo.insertions;
      del += repo.deletions;
    }
    const reviews = verdicts.filter(v => v.role === 'verifier');
    const last = reviews.at(-1);
    lines.push(`交付回执：改动 ${files} 文件 +${ins}/-${del}`);
    lines.push(`分支：${branches.map(b => `${b.branch}（${b.merged ? '已合并' : '未合并'}${b.removed ? '，已移除' : ''}）`).join('、') || '无'}`);
    lines.push(`独立验收：${reviews.length} 条${last ? ` · ${last.member}：${last.body.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`);
  }
  if (url) lines.push(`工作台：${url}${deliveryId ? `（浏览器打开：darwin ui --delivery ${deliveryId}）` : ''}`);
  const recent = Array.isArray(messages) ? messages : [];
  if (recent.length) {
    lines.push('', ...recent.map(msg => formatRoomMessage(msg, room?.members)));
  } else {
    lines.push('', '暂无公开板消息。');
  }
  return lines.join('\n');
}

export function createWorkbenchClient(stateDir, { fetchImpl = fetch } = {}) {
  let origin, session;

  async function send(url, options) {
    try { return await fetchImpl(url, { ...options, redirect: 'error' }); }
    catch (error) {
      if (error?.name === 'AbortError' || options?.signal?.aborted) throw error;
      throw new Error(workbenchOffline, { cause: error });
    }
  }

  function readDescriptor() {
    let descriptor;
    try { descriptor = JSON.parse(readFileSync(join(stateDir, 'workbench.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') throw new Error(workbenchOffline); throw error; }
    const url = new URL(descriptor.origin);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.href !== `${url.origin}/`
      || typeof descriptor.bootstrap !== 'string' || !descriptor.bootstrap) throw new Error('本机工作台入口描述无效。');
    return { url, bootstrap: descriptor.bootstrap };
  }

  async function mintTicketUrl(deliveryId) {
    const { url, bootstrap } = readDescriptor();
    const ticketResponse = await send(`${url.origin}/api/tickets`, {
      method: 'POST', headers: { Authorization: `Bearer ${bootstrap}` }, signal: AbortSignal.timeout(5000),
    });
    if (!ticketResponse.ok) throw new Error(`本机工作台配对失败（HTTP ${ticketResponse.status}）。`);
    const paired = new URL((await ticketResponse.json()).url);
    const ticket = new URLSearchParams(paired.hash.slice(1)).get('ticket');
    if (paired.origin !== url.origin || !ticket) throw new Error('本机工作台配对回执无效。');
    if (deliveryId) paired.searchParams.set('delivery', deliveryId);
    return { origin: url.origin, url: paired.href, ticket };
  }

  async function pair() {
    const { origin: targetOrigin, ticket } = await mintTicketUrl();
    const response = await send(`${targetOrigin}/api/pair`, {
      method: 'POST', headers: { Origin: targetOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }), signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`本机工作台配对失败（HTTP ${response.status}）。`);
    const { csrf } = await response.json();
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    if (!cookie?.startsWith('god_workbench=') || !csrf) throw new Error('本机工作台配对回执无效。');
    origin = targetOrigin;
    return { cookie, csrf };
  }

  async function ensureSession() {
    return session ??= pair().catch(error => { session = undefined; throw error; });
  }

  async function request(method, path, body, { retryAuth = true, signal } = {}) {
    const { cookie, csrf } = await ensureSession();
    const url = new URL(path, origin);
    if (url.origin !== origin || !url.pathname.startsWith('/api/')) throw new Error('工作台 API 路径无效。');
    const timeout = AbortSignal.timeout(120_000);
    const reqSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const response = await send(url.href, {
      method, signal: reqSignal,
      headers: method === 'GET' ? { Cookie: cookie }
        : { Cookie: cookie, Origin: origin, 'X-God-Csrf': csrf, 'Content-Type': 'application/json' },
      body: method === 'POST' ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401 && retryAuth) {
      session = undefined;
      return request(method, path, body, { retryAuth: false, signal });
    }
    const result = await response.json();
    if (!response.ok) {
      const error = new Error(result.error?.message ?? `工作台请求失败（HTTP ${response.status}）。`);
      error.status = response.status;
      throw error;
    }
    return result;
  }

  function subscribe(onEvent, { signal, reconnectMs = 1000 } = {}) {
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let cursor = null;
    let delayMs = reconnectMs;

    const sleep = ms => new Promise(resolve => {
      if (combined.aborted) return resolve();
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
      combined.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });

    const loop = (async () => {
      while (!combined.aborted) {
        try {
          const { cookie } = await ensureSession();
          if (cursor === null) {
            let info;
            try { info = await request('GET', '/api/session'); } catch { return; }
            if (!Number.isSafeInteger(info?.eventCursor)) return;
            cursor = info.eventCursor;
          }
          const response = await send(`${origin}/api/events?after=${cursor}`, {
            method: 'GET', signal: combined, headers: { Cookie: cookie, Accept: 'text/event-stream' },
          });
          if (response.status === 401) { session = undefined; continue; }
          if (!response.ok || !response.body || !/^text\/event-stream/i.test(response.headers.get('content-type') ?? '')) return;
          delayMs = reconnectMs;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (!combined.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split(/\r?\n\r?\n/);
            buffer = blocks.pop() ?? '';
            for (const block of blocks) {
              if (!block.trim()) continue;
              let eventName = 'message', eventId, dataLines = [];
              for (const line of block.split(/\r?\n/)) {
                if (line.startsWith(':')) continue;
                if (line.startsWith('event:')) eventName = line.slice(6).trim();
                else if (line.startsWith('id:')) eventId = line.slice(3).trim();
                else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
              }
              if (eventId !== undefined && /^\d+$/.test(eventId)) cursor = Number(eventId);
              if (eventName === 'change' || eventName === 'reset' || eventName === 'room_activity') {
                let data = null;
                if (dataLines.length) { try { data = JSON.parse(dataLines.join('\n')); } catch {} }
                onEvent({ event: eventName, data });
              }
            }
          }
        } catch {
          if (combined.aborted) return;
        }
        if (combined.aborted) return;
        await sleep(delayMs);
        delayMs = Math.min(delayMs * 2, 5000);
      }
    })();
    void loop.catch(() => {});
    return { stop() { controller.abort(); }, done: loop };
  }

  return {
    get origin() { return origin; },
    get: (path, options) => request('GET', path, undefined, options),
    post: (path, body, options) => request('POST', path, body, options),
    ticketUrl: async deliveryId => (await mintTicketUrl(deliveryId)).url,
    subscribe,
  };
}

const string = { type: 'string', minLength: 1 };
const strings = { type: 'array', items: string };
const boolean = { type: 'boolean' };
const subagentTask = {
  role: string, task: string, mode: { type: 'string', enum: ['read', 'write'] }, model: string,
  agent: { type: 'string', enum: ['darwin', 'codex', 'claude', 'agy'] }, profile: string,
  reasoningEffort: string, serviceTier: string, sessionId: string,
};
const runFile = promisify(execFile);

function result(details, text = typeof details === 'string' ? details : JSON.stringify(details, null, 2)) {
  return { content: [{ type: 'text', text }], details };
}

export function createDarwinTools({ cwd, config = {}, stateDir, projectId, hindsight, runTea, runSubagent, notifyMain, onStepsUpdate,
  getDefaultRoomId, getAllowedRoomIds, onRoomStarted,
  runGh = async (args, options) => (await runFile('gh', args, options)).stdout,
  workbenchClient = createWorkbenchClient(stateDir),
}) {
  const resolveAllowedRooms = () => {
    if (typeof getAllowedRoomIds !== 'function') return null;
    const raw = getAllowedRoomIds();
    return raw instanceof Set ? raw : new Set(raw ?? []);
  };
  const isRoomExecution = mode => mode === 'room/v1' || mode === 'room/v2';
  return [
    {
      name: 'darwin_tea', label: 'Darwin 茶话', description: '在当前代码库发起双视角只读探讨。',
      parameters: { type: 'object', properties: { question: string, perspectives: strings }, required: ['question'] },
      async execute(_id, { question, perspectives }, signal) {
        if (!runTea) return result('当前会话未接入 Darwin 茶话。');
        const tea = await runTea({ cwd, projectId, question, perspectives, signal });
        return result(tea, tea.markdown);
      },
    },
    ...(runSubagent ? [{
      name: 'darwin_subagent', label: 'Darwin 子代理',
      description: '派发 1 到 6 个持久子代理进行只读调研或写入分治，可选本机 codex、claude、agy 或预设 profile（如 codex-sol、codex-astra）。connect 或 spawn 可传入已有 sessionId 并双向通信。支持 background 后台执行、send 续聊、list/status 查询、wait 汇总和 abort 中止。',
      parameters: { type: 'object', properties: {
        ...subagentTask,
        action: { type: 'string', enum: ['spawn', 'connect', 'send', 'list', 'status', 'wait', 'abort'] },
        background: boolean, agentId: string, agentIds: strings, message: string, wait: boolean,
        tasks: { type: 'array', minItems: 1, maxItems: 6,
          items: { type: 'object', properties: subagentTask, required: ['task'] } },
      } },
      async execute(_id, args, signal) {
        const out = await runSubagent({ ...args, cwd, signal });
        return result(out, out.markdown ?? JSON.stringify(out, null, 2));
      },
    }] : []),
    ...(notifyMain ? [{
      name: 'notify_main', label: '汇报给主线程', description: '向主线程实时发送重要进展、关键发现或请示。',
      parameters: { type: 'object', required: ['message'], properties: { message: string } },
      execute(_id, { message }) {
        notifyMain(message);
        return result({ delivered: true }, '已发送给主线程。');
      },
    }] : []),
    ...(onStepsUpdate ? [{
      name: 'darwin_steps', label: '步骤清单',
      description: '更新终端实时步骤清单（3–12 个有序步骤，每次传完整列表；传空数组清空）。',
      parameters: { type: 'object', required: ['steps'], properties: {
        steps: {
          type: 'array', maxItems: 12,
          items: {
            type: 'object', required: ['title', 'status'],
            properties: {
              title: string,
              status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'skipped', 'failed'] },
            },
          },
        },
      } },
      execute(_id, { steps = [] }) {
        const normalized = Array.isArray(steps) ? steps.filter(s => s && typeof s.title === 'string' && s.title.trim()).slice(0, 12).map(s => ({
          title: s.title.trim(),
          status: ['pending', 'in_progress', 'done', 'skipped', 'failed'].includes(s.status) ? s.status : 'pending',
        })) : [];
        onStepsUpdate(normalized);
        const done = normalized.filter(s => s.status === 'done').length;
        return result({ count: normalized.length, done }, normalized.length ? `已更新步骤清单（${done}/${normalized.length} 完成）。` : '已清空步骤清单。');
      },
    }] : []),
    {
      name: 'darwin_history', label: '未发生的历史', description: '读取、记录、重开或采纳当前项目未选中的方案。',
      parameters: { type: 'object', required: ['action'], properties: {
        action: { type: 'string', enum: ['list', 'record', 'reopen', 'adopt'] },
        topic: string, chosen: string, alternative: string, reason: string, reopenWhen: string, files: strings,
        id: string, note: string, query: string,
      } },
      async execute(_id, { action, topic, chosen, alternative, reason, reopenWhen, files, id, note, query }) {
        const { defaultHistoryPath, listAlternatives, recordAlternative, updateAlternative,
          findRelevantAlternatives, formatAlternativesMarkdown } = await import('./darwin-history.mjs');
        const store = { storePath: defaultHistoryPath({ stateDir, cwd }), project: projectId ?? '' };
        switch (action) {
          case 'list': {
            const items = query ? findRelevantAlternatives({ ...store, query }) : listAlternatives(store);
            return result(items, formatAlternativesMarkdown(items) || '没有匹配的未发生的历史记录。');
          }
          case 'record': return result(recordAlternative({ ...store, topic, chosen, alternative, reason, reopenWhen, files, hindsight }));
          case 'reopen':
          case 'adopt':
            if (!id) throw new Error('重开或采纳方案时必须提供 id。');
            if (!listAlternatives(store).some(item => item.id === id)) throw new Error(`当前项目找不到未发生的历史记录：${id}`);
            return result(updateAlternative({ storePath: store.storePath, id, status: action === 'reopen' ? 'reopened' : 'adopted', note }));
        }
      },
    },
    {
      name: 'darwin_memory', label: 'Darwin 项目记忆', description: '召回、保存项目记忆或查看 Hindsight 状态。',
      parameters: { type: 'object', required: ['action'], properties: {
        action: { type: 'string', enum: ['recall', 'retain', 'status'] },
        query: string, title: string, content: string, kind: string, tags: strings, limit: { type: 'integer', minimum: 0 },
      } },
      async execute(_id, { action, query, title, content, kind, tags, limit }) {
        if (!hindsight) return result('当前会话未配置 Hindsight 项目记忆。');
        if (action === 'recall' && !query?.trim()) throw new Error('召回记忆需要 query。');
        if (action === 'retain' && (!title?.trim() || !content?.trim())) throw new Error('保存记忆需要 title 和 content。');
        try {
          switch (action) {
            case 'recall': return result(await hindsight.recall({ projectId, query, tags, limit }));
            case 'retain': return result(await hindsight.retain({ projectId, title, content, kind, tags }));
            case 'status': {
              const status = await hindsight.status();
              return status.online === false ? result(status, 'Hindsight 当前离线。') : result(status);
            }
          }
        } catch (error) { return result(`Hindsight 暂不可用：${error.message}`); }
      },
    },
    {
      name: 'darwin_delivery', label: 'Darwin 研发交付', description: '列出、查看或发起交付，或对待决事项提交拍板。',
      parameters: { type: 'object', required: ['action'], properties: {
        action: { type: 'string', enum: ['list', 'status', 'start', 'decide'] },
        deliveryId: string, title: string, body: { type: 'string' }, acceptance: { type: 'string' }, approve: boolean, note: string,
      } },
      async execute(_id, { action, deliveryId, title, body, acceptance, approve, note }) {
        const allowed = resolveAllowedRooms();
        if (action === 'list') {
          const payload = await workbenchClient.get('/api/deliveries');
          if (allowed !== null && Array.isArray(payload?.deliveries)) {
            return result({
              ...payload,
              deliveries: payload.deliveries.filter(row => !isRoomExecution(row.executionMode) || allowed.has(row.id)),
            });
          }
          return result(payload);
        }
        if (action === 'start') {
          if (!projectId || !title?.trim()) throw new Error('发起交付需要已配置的项目和 title。');
          const source = await workbenchClient.post('/api/sources/local', { project: projectId, title, body, acceptance });
          const input = { projectId, sourceId: source.sourceId, objectId: source.id, type: 'requirement' };
          const { snapshotId, mappingRevision, integrationDigest, prepareHash } = await workbenchClient.post('/api/requirements/prepare', input);
          const { id } = await workbenchClient.post('/api/deliveries', {
            ...input, snapshotId, mappingRevision, integrationDigest, prepareHash, requestKey: randomUUID(),
          });
          const url = `${workbenchClient.origin ?? ''}/?delivery=${encodeURIComponent(id)}`;
          return result({ deliveryId: id, url }, `交付已发起：${id}\n工作台：${url}`);
        }
        if (!deliveryId) throw new Error('查看或拍板时必须提供 deliveryId。');
        const path = `/api/deliveries/${encodeURIComponent(deliveryId)}`;
        if (action === 'status') {
          const delivery = await workbenchClient.get(path);
          if (allowed !== null && isRoomExecution(delivery?.executionMode) && !allowed.has(deliveryId)) {
            throw new Error(`当前会话未关联该小黑屋（${deliveryId}），不能读取其他会话的小黑屋。`);
          }
          return result(delivery);
        }
        if (!note?.trim()) throw new Error('提交拍板需要 note。');
        const delivery = await workbenchClient.get(path);
        if (allowed !== null && isRoomExecution(delivery?.executionMode) && !allowed.has(deliveryId)) {
          throw new Error(`当前会话未关联该小黑屋（${deliveryId}），不能操作其他会话的小黑屋。`);
        }
        return result(await workbenchClient.post(`${path}/actions`, {
          action: 'decide', expectedRevision: delivery.revision, note, requestKey: randomUUID(),
          ...(approve === undefined ? {} : { approveImplementation: approve, reviseDesign: !approve }),
        }));
      },
    },
    {
      name: 'darwin_room', label: 'Darwin 小黑屋', description: '列出、查询状态、发起或向本机小黑屋多 Agent 协作室发消息。',
      parameters: { type: 'object', required: ['action'], properties: {
        action: { type: 'string', enum: ['list', 'playbooks', 'status', 'start', 'message'] },
        deliveryId: string, title: string, playbookId: string, body: { type: 'string' }, acceptance: { type: 'string' }, text: string,
        backend: { type: 'string', enum: ['codex', 'agy'] }, model: string, mentions: strings,
      } },
      async execute(_id, { action, deliveryId, title, playbookId, body, acceptance, backend, model, text, mentions }) {
        if (action === 'playbooks') {
          const { playbooks } = await workbenchClient.get('/api/rooms/v2/playbooks');
          return result(playbooks, playbooks.map(p => `- ${p.id} · ${p.name}：${p.guidance}`).join('\n'));
        }
        const allowed = resolveAllowedRooms();
        if (action === 'list') {
          if (allowed !== null && allowed.size === 0) return result([], '当前会话暂无关联的小黑屋。');
          const { deliveries } = await workbenchClient.get('/api/deliveries');
          const rooms = deliveries
            .filter(row => isRoomExecution(row.executionMode) && (allowed === null || allowed.has(row.id)))
            .map(({ id, roomId, executionMode, title, project, stage, state }) => ({
              id, roomId, executionMode, title, project, stage, state, url: `${workbenchClient.origin}/?delivery=${encodeURIComponent(id)}`,
            }));
          const text = rooms.length
            ? [`共 ${rooms.length} 个小黑屋：`, ...rooms.map(r => `- ${r.title} (${r.id}) · ${r.project} · ${roomStateLabel(r.state)}`)].join('\n')
            : (allowed !== null ? '当前会话暂无关联的小黑屋。' : '暂无小黑屋。');
          return result(rooms, text);
        }
        if (action === 'start') {
          if (!projectId || !title?.trim()) throw new Error('发起小黑屋需要已配置的项目和 title。');
          const goal = [body?.trim(), acceptance?.trim() ? `验收标准：\n${acceptance.trim()}` : ''].filter(Boolean).join('\n\n') || title.trim();
          const started = await workbenchClient.post('/api/rooms/v2/start', {
            projectId, title: title.trim(), goal, directory: cwd, ...(playbookId ? { playbookId } : {}),
            ...(backend ? { coordinatorBackend: backend } : {}), ...(model ? { coordinatorModel: model } : {}), requestKey: randomUUID(),
          });
          const url = `${workbenchClient.origin}/?delivery=${encodeURIComponent(started.deliveryId)}`;
          const details = { deliveryId: started.deliveryId, roomId: started.roomId, state: started.state, executionMode: 'room/v2', url };
          onRoomStarted?.({ ...details, title: title.trim() });
          return result(details, `小黑屋已发起：${title.trim()}（${started.deliveryId}）\n工作台：${url}`);
        }
        const targetId = deliveryId || getDefaultRoomId?.();
        if (!targetId) {
          throw new Error(allowed !== null
            ? '当前会话尚未关联小黑屋，请先通过 /room 发起或挂载后再查看。'
            : '查看小黑屋或发消息时必须提供 deliveryId。');
        }
        if (allowed !== null && !allowed.has(targetId)) {
          throw new Error(`当前会话未关联该小黑屋（${targetId}），不能读取或操作其他会话的小黑屋。`);
        }
        if (action === 'message' && !text?.trim()) throw new Error('向小黑屋发消息需要 text。');
        const deliveryPath = `/api/deliveries/${encodeURIComponent(targetId)}`;
        const delivery = await workbenchClient.get(deliveryPath);
        const roomV2 = delivery.executionMode === 'room/v2';
        const path = `${deliveryPath}/${roomV2 ? 'room2' : 'room'}`;
        if (action === 'status') {
          const [room, firstPage] = await Promise.all([workbenchClient.get(path), workbenchClient.get(`${path}/messages`)]);
          let messages = firstPage.messages.slice(-50);
          for (let page = firstPage; page.nextCursor;) {
            page = await workbenchClient.get(`${path}/messages?afterSeq=${page.nextCursor}`);
            messages = [...messages, ...page.messages].slice(-50);
          }
          const url = workbenchClient.origin ? `${workbenchClient.origin}/?delivery=${encodeURIComponent(targetId)}` : undefined;
          return result({ room, messages }, formatRoomStatus(room, messages, { url, deliveryId: targetId, delivery }));
        }
        if (roomV2) {
          const resolvedMentions = mentions ?? (/@\w/.test(text) ? undefined : ['coordinator']);
          return result(await workbenchClient.post(`${path}/messages`, {
            text, ...(resolvedMentions ? { mentions: resolvedMentions } : {}), requestKey: randomUUID(),
          }));
        }
        const { revision } = await workbenchClient.get(path);
        return result(await workbenchClient.post(`${path}/messages`, { text, expectedRevision: revision, requestKey: randomUUID() }));
      },
    },
    {
      name: 'darwin_issues', label: 'GitHub Issues', description: '查看 GitHub Issue，或生成定时巡检与快修任务模板。',
      parameters: { type: 'object', required: ['action'], properties: {
        action: { type: 'string', enum: ['list', 'view', 'watch_task'] }, repo: string,
        number: { type: 'integer', minimum: 1 }, query: string,
        state: { type: 'string', enum: ['open', 'closed', 'all'] }, schedule: string, overwrite: boolean,
      } },
      async execute(_id, { action, repo, number, query, state, schedule = '0 9 * * *', overwrite }, signal) {
        if (action === 'watch_task') {
          if (!projectId) throw new Error('生成定时任务需要已配置的项目。');
          const { parseCron } = await import('./scheduler.mjs');
          parseCron(schedule);
          const slug = (repo ?? projectId).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 52);
          const id = `issue-watch-${slug}`;
          const directory = resolve(cwd, config.tasksDir ?? 'tasks');
          const path = join(directory, `${id}.mjs`);
          const selection = [repo && `仓库 ${repo}`, query && `搜索 ${query}`, `状态 ${state ?? 'open'}`].filter(Boolean).join('，');
          const prompt = `用 gh 巡检 GitHub Issues（${selection}）。按影响整理新问题，对范围明确、改动小且可验证的问题做最小修复并运行相关测试。不要提交、推送或修改 Issue。报告 Issue 链接、修复与验证结果，以及需人工处理的事项。`;
          mkdirSync(directory, { recursive: true });
          try {
            writeFileSync(path, `export default {\n  id: ${JSON.stringify(id)},\n  project: ${JSON.stringify(projectId)},\n  agent: ${JSON.stringify(config.defaultAgent ?? 'codex')},\n  schedule: ${JSON.stringify(schedule)},\n  prompt() { return ${JSON.stringify(prompt)}; },\n};\n`, { flag: overwrite ? 'w' : 'wx' });
          } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            return result({ path, written: false }, `任务已存在，未覆盖：${path}`);
          }
          return result({ path, id, written: true }, `已生成 ${path}。请在工作台「自动化」页点击重新加载。`);
        }
        if (action === 'view' && !number) throw new Error('查看 Issue 需要 number。');
        const args = action === 'list'
          ? ['issue', 'list', '--json', 'number,title,state,labels,url,updatedAt']
          : ['issue', 'view', String(number), '--json', 'number,title,body,comments,labels,state,url'];
        if (repo) args.push('--repo', repo);
        if (action === 'list' && query) args.push('--search', query);
        if (action === 'list' && state) args.push('--state', state);
        return result(JSON.parse(await runGh(args, { cwd, signal })));
      },
    },
  ];
}
