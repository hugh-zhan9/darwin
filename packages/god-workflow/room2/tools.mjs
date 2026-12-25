import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { safeError } from '../../../src/diagnostics.mjs';
import { requireValue, WorkbenchError } from '../../god-core/errors.mjs';

const string = { type: 'string' };
const choice = (...values) => ({ type: 'string', enum: values });
const tool = (name, description, properties, required) => ({
  name, description, inputSchema: { type: 'object', properties, ...(required ? { required } : {}), additionalProperties: false }
});

export const DEFAULT_ROOM2_BACKENDS = ['codex', 'agy'];

export function buildRoom2Tools(allowedBackends = DEFAULT_ROOM2_BACKENDS) {
  const backends = Array.isArray(allowedBackends) && allowedBackends.length ? [...new Set(allowedBackends)] : DEFAULT_ROOM2_BACKENDS;
  return [
    tool('board_post', '向公开板发消息，用 @成员名 唤醒对方。', {
      text: string, kind: choice('chat', 'brief', 'handoff', 'verdict', 'notice'), mentions: { type: 'array', items: string }
    }, ['text']),
    tool('board_read', '按消息序号读取公开板。', {
      afterSeq: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 }
    }),
    tool('member_add', `邀请成员并交给对方一项任务。可选后端仅限：${backends.join('、')}。`, {
      name: string, role: choice('worker', 'verifier', 'scout'), backend: choice(...backends),
      model: string, workspaceMode: choice('inherit', 'worktree'), brief: string
    }, ['name', 'brief']),
    tool('member_kill', '移除成员并清理其私有工作区。', { name: string, reason: string, force: { type: 'boolean' } }, ['name']),
    tool('ask_create', '向用户发起带版本号的结构化决策请求（仅用户可回答，Agent 不可回答）。', {
      kind: choice('question', 'approval'),
      title: string,
      detail: string,
      options: {
        type: 'array',
        items: {
          type: 'object',
          properties: { id: string, label: string, description: string },
          required: ['id', 'label'],
          additionalProperties: false
        }
      },
      allowCustom: { type: 'boolean' }
    }, ['kind', 'title']),
    tool('conflict_declare', '声明多个成员将同时修改的共享路径冲突，自动发起带版本号的人工冲突决策 Ask（owner:<member> | first:<member> | ignore）。', {
      path: string,
      members: { type: 'array', items: string },
      detail: string
    }, ['path', 'members']),
    tool('lesson_record', '记录返工经验条目（仅 coordinator 或 verifier 可调用），后续派活/唤醒对应成员时自动带入。', {
      targetMember: string,
      text: string
    }, ['text']),
    tool('room_complete', '目标已完成并收口时，将小黑屋标记为已完成并写入最终总结（仅 coordinator 可调用）。', { summary: string }, ['summary']),
    tool('room_status', '查看房间和当前成员状态。', {})
  ];
}

export const ROOM2_TOOLS = buildRoom2Tools();

export function parseMentions(text, explicitMentions, validNames, senderName) {
  const names = [...text.matchAll(/(?:^|[\s([{"'，。！？：；、])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})/g)].map(match => match[1].toLowerCase());
  if (Array.isArray(explicitMentions)) names.push(...explicitMentions.map(name => name.trim().toLowerCase()));
  const sender = senderName.toLowerCase();
  return [...new Set(names.filter(name => name !== sender && (name === 'all' || name === 'user' || validNames.has(name))))];
}

export function createRoom2ToolExecutor(runner, { roomId, memberName }) {
  return {
    hasTool: name => ROOM2_TOOLS.some(tool => tool.name === name),
    async callTool(name, args = {}) {
      requireValue(args && typeof args === 'object' && !Array.isArray(args), 'invalid_arguments', '工具参数必须为对象。', 400);
      switch (name) {
        case 'board_post':
          runner.markPostedInTurn(roomId, memberName);
          return runner.postMessage(roomId, { senderKind: 'member', senderName: memberName, text: args.text, kind: args.kind, mentions: args.mentions });
        case 'board_read': return runner.listMessages(roomId, args);
        case 'member_add': return runner.addMember(roomId, memberName, args);
        case 'member_kill': return runner.killMember(roomId, memberName, args);
        case 'ask_create': return runner.createAskByMember(roomId, memberName, args);
        case 'conflict_declare': return runner.declareConflict(roomId, memberName, args);
        case 'lesson_record': return runner.recordLesson(roomId, memberName, args);
        case 'ask_answer':
          throw new WorkbenchError('ask_answer_forbidden', 'Agent 禁止回答人工 Ask，请等待用户在工作台或 API 确认。', 403);
        case 'room_complete': return runner.completeByMember(roomId, memberName, args);
        case 'room_status': return runner.status(roomId);
        default: throw new WorkbenchError('unknown_tool', '未知房间工具。', 400);
      }
    }
  };
}

async function callMcpTool(executor, { name, arguments: args }) {
  try {
    return { content: [{ type: 'text', text: JSON.stringify(await executor.callTool(name, args)) }] };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: safeError(error) }] };
  }
}

export function createRoom2McpServer(executor, tools = ROOM2_TOOLS) {
  const instance = new McpServer({ name: 'room2', version: '1.0.0' }, { capabilities: { tools: {} } });
  instance.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  instance.server.setRequestHandler(CallToolRequestSchema, request => callMcpTool(executor, request.params));
  return instance;
}

export class Room2McpBridge {
  constructor(runner) {
    this.runner = runner;
    this.tokens = new Map();
  }

  async ensureStarted() {
    if (!this.listener) {
      this.listener = createServer((req, res) => {
        void this.handle(req, res).catch(error => {
          (this.runner.g?.log ?? console.error)('Room2 MCP 请求失败：' + safeError(error));
          res.writeHead(500).end();
        });
      });
      this.started = once(this.listener, 'listening');
      this.listener.listen(0, '127.0.0.1').unref();
    }
    await this.started;
  }

  register(roomId, memberName) {
    const { port } = this.listener.address();
    const token = randomBytes(32).toString('base64url');
    this.tokens.set(roomId + '/' + memberName, { token: Buffer.from(token), roomId, memberName });
    return {
      token,
      gateUrl: `http://127.0.0.1:${port}/gate`,
      server: { type: 'http', name: 'room2', url: `http://127.0.0.1:${port}/mcp`, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }
    };
  }

  revoke(roomId, memberName) { this.tokens.delete(roomId + '/' + memberName); }

  async handle(req, res) {
    if (req.url !== '/mcp' && req.url !== '/gate') return res.writeHead(404).end();
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
    const authenticate = () => {
      const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? '');
      if (!match) return undefined;
      const candidate = Buffer.from(match[1]);
      return [...this.tokens.values()].find(({ token }) => timingSafeEqual(token, candidate));
    };
    if (!authenticate()) return res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();

    const chunks = [];
    let bytes = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > 256 * 1024) {
        req.resume();
        return res.writeHead(413).end();
      }
      chunks.push(chunk);
    }
    const identity = authenticate();
    if (!identity) return res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();

    if (req.url === '/gate') {
      let payload;
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch {
        return res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ decision: 'deny', reason: 'invalid gate JSON' }));
      }
      let result;
      try {
        result = this.runner.evaluateGate(identity.roomId, identity.memberName, payload);
      } catch (error) {
        const status = error instanceof WorkbenchError ? error.status : 500;
        const reason = safeError(error);
        if ((req.headers.accept ?? '').includes('text/plain')) {
          return res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(`deny\n${reason}\n`);
        }
        return res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ decision: 'deny', reason }));
      }
      if ((req.headers.accept ?? '').includes('text/plain')) {
        const body = result.decision === 'allow' ? 'allow\n' : `deny\n${result.reason}\n`;
        return res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(body);
      }
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
    }

    const reply = payload => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', ...payload }));
    let message;
    try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return reply({ id: null, error: { code: -32700, message: 'Parse error' } }); }
    if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
        ('id' in message && !['string', 'number'].includes(typeof message.id))) {
      return reply({ id: null, error: { code: -32600, message: 'Invalid request' } });
    }
    const { id, method, params } = message;
    if (id === undefined) return res.writeHead(202).end();
    let result;
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        result = {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION,
          capabilities: { tools: {} }, serverInfo: { name: 'room2', version: '1.0.0' }
        };
        break;
      }
      case 'tools/list': {
        const active = this.runner.availableBackends?.();
        result = { tools: buildRoom2Tools(active?.length ? active : this.runner.enabledBackends?.()) };
        break;
      }
      case 'tools/call':
        if (typeof params?.name !== 'string') return reply({ id, error: { code: -32602, message: 'Invalid params' } });
        result = await callMcpTool(createRoom2ToolExecutor(this.runner, identity), params);
        break;
      default: return reply({ id, error: { code: -32601, message: 'Method not found' } });
    }
    return reply({ id, result });
  }

  close() {
    this.tokens.clear();
    if (this.listener?.listening) this.listener.close();
    else this.listener?.once('listening', () => this.listener.close());
  }
}
