import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { PiMcp } from '../src/agents/pi-mcp.mjs';

test('MCP preparation diagnostics identify the failing phase without exposing headers or URL credentials', async t => {
  for (const phase of ['connect', 'tools/list']) await t.test(phase, async t => {
    let calls = 0;
    const secret = 'private-mcp-credential';
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      let text = ''; for await (const chunk of req) text += chunk;
      const body = JSON.parse(text); calls++;
      if (phase === 'connect' || body.method === 'tools/list') {
        res.writeHead(403).end(`Invalid credential ${secret}; url=https://host/path?token=${secret}`); return;
      }
      if (!('id' in body)) { res.writeHead(202).end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const mcp = new PiMcp({ fixture: { type: 'http', url: `http://127.0.0.1:${server.address().port}`, headers: { Authorization: `Bearer ${secret}` } } }, ['mcp__fixture__read']);
    t.after(async () => { await mcp.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    await assert.rejects(mcp.open(), error => {
      assert.match(error.message, new RegExp(phase));
      assert.match(error.message, /403/);
      assert.doesNotMatch(error.message, /private-mcp-credential|token=/);
      return true;
    });
    assert.equal(calls, phase === 'connect' ? 1 : 3);
  });
});
