import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export function validatePiMcp(servers = {}, tools = []) {
  for (const [name, server] of Object.entries(servers)) {
    let url;
    try { url = new URL(server.url); } catch { /* Report configuration without credentials. */ }
    if (!/^[\w-]+$/.test(name) || server.type !== 'http' || !url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('pi MCP 仅支持具名的 HTTP 服务器（type: http）。');
    if (server.headers !== undefined && (!server.headers || typeof server.headers !== 'object' || Array.isArray(server.headers) || Object.values(server.headers).some(v => typeof v !== 'string'))) throw new Error('pi MCP headers 必须是字符串映射。');
  }
  if (Object.keys(servers).length && (!Array.isArray(tools) || !tools.length)) throw new Error('pi MCP 必须通过 tools 显式允许工具。');
}

// Credentials and HTTP transport stay in god; the pi child receives schemas only.
export class PiMcp {
  clients = [];
  definitions = [];
  routes = new Map();
  constructor(servers = {}, tools = []) {
    validatePiMcp(servers, tools);
    Object.assign(this, { servers, tools });
  }
  async open() {
    this.ready ??= this.connect().catch(error => { this.ready = undefined; throw error; });
    return this.ready;
  }
  async connect() {
    this.clients = []; this.definitions = []; this.routes.clear();
    let stage = 'connect', serverName = '';
    try {
      for (const [server, config] of Object.entries(this.servers)) {
        serverName = server; stage = 'connect';
        const client = new Client({ name: 'god-pi', version: '1.0.0' });
        this.clients.push(client);
        const transport = new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers }, reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 } });
        await client.connect(transport, { timeout: 15000 });
        stage = 'tools/list';
        let cursor;
        do {
          const page = await client.listTools(cursor ? { cursor } : {}, { timeout: 15000 });
          for (const tool of page.tools) {
            const name = `mcp__${server}__${tool.name}`;
            if (!this.tools.some(pattern => name === pattern || name.startsWith(pattern.endsWith('*') ? pattern.slice(0, -1) : pattern + '__'))) continue;
            if (!/^[\w-]{1,128}$/.test(name) || this.routes.has(name)) throw new Error('Invalid MCP tool name');
            this.definitions.push({ name, description: tool.description ?? tool.name, inputSchema: tool.inputSchema });
            this.routes.set(name, { client, name: tool.name });
          }
          cursor = page.nextCursor;
        } while (cursor);
      }
      if (Object.keys(this.servers).length && !this.definitions.length) throw new Error('No permitted tools');
    } catch (error) {
      await this.close();
      // Upstream response bodies can echo transformed credentials; never forward them.
      const networkCode = error.cause?.code;
      const detail = error.message === 'No permitted tools' ? '没有匹配 tools 配置的工具'
        : error.message === 'Invalid MCP tool name' ? '工具名称无效或重复'
          : ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(networkCode) ? networkCode
            : error.code === -32001 || error.name === 'TimeoutError' ? '请求超时' : '请求失败';
      const code = Number.isInteger(error.code) ? ` / ${error.code}` : '';
      throw new Error(`pi MCP 连接或工具发现失败（${serverName} / ${stage}${code}）：${detail}。请检查服务器、凭证和 tools 配置。`);
    }
  }
  async call(name, args, signal) {
    const route = this.routes.get(name);
    if (!route) throw new Error('MCP 工具未授权。');
    try { return await route.client.callTool({ name: route.name, arguments: args }, undefined, { signal, timeout: 120000 }); }
    catch { throw new Error('MCP 调用失败或已取消；未重发。'); }
  }
  async close() {
    await Promise.allSettled(this.clients.map(client => client.close()));
    this.ready = undefined;
  }
}
