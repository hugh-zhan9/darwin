import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { WorkbenchServer } from '../../packages/god-core/http.mjs';

let bundle;
export async function pairedWorkbench(t, f, { holdFirstReply = false, suggestion = 'business' } = {}) {
  const reply = Promise.withResolvers(), requests = [];
  const server = new WorkbenchServer({ gateway: f.gateway, assets: f.dir });
  const handle = server.handle.bind(server);
  // Use the same loopback listener for the classifier protocol. Only the
  // classifier reply is scripted. The gateway owns the request and its effects.
  server.handle = async (req, res) => {
    if (req.url !== '/v1/attribution' || req.method !== 'POST') return handle(req, res);
    const body = await server.body(req);
    requests.push({ headers: req.headers, body });
    if (holdFirstReply && requests.length === 1) await reply.promise;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ suggestion }));
  };
  await server.start();
  t.after(async () => { reply.resolve(); await server.close(); });

  const request = (path, options) => {
    const url = new URL(path, server.origin);
    assert.equal(url.origin, server.origin);
    return fetch(url, { ...options, redirect: 'error' });
  };
  const ticket = await request('/api/tickets', { method: 'POST', headers: { Authorization: `Bearer ${server.bootstrap}` } });
  assert.equal(ticket.status, 200);
  const pair = await request('/api/pair', { method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket: new URL((await ticket.json()).url).hash.slice('#ticket='.length) }) });
  assert.equal(pair.status, 200);
  await pair.json();
  const cookie = pair.headers.get('set-cookie').split(';')[0];
  const read = path => request(path, { headers: { Cookie: cookie } });
  const get = async path => {
    const response = await read(path);
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const findingsPath = id => `/api/deliveries/${id}/findings`;
  function page(id) {
    const dom = new JSDOM('<div id="root"></div>', { url: `${server.origin}/?delivery=${id}`, runScripts: 'outside-only' });
    const { window } = dom, doc = window.document;
    t.after(() => window.close());
    // JSDOM has neither browser fetch nor EventSource. The page's refresh
    // button uses real paired GETs. P-003 exercises event-driven refresh.
    window.EventSource = class extends window.EventTarget { close() {} };
    window.fetch = (path, options) => {
      assert.equal(options?.method ?? 'GET', 'GET');
      return read(path);
    };
    bundle ??= buildSync({ absWorkingDir: fileURLToPath(new URL('../..', import.meta.url)),
      entryPoints: ['packages/god-ui/main.jsx'], bundle: true, format: 'iife', platform: 'browser',
      loader: { '.css': 'empty' }, write: false, define: { 'process.env.NODE_ENV': '"production"' } }).outputFiles[0].text;
    window.eval(bundle);
    const section = () => doc.querySelector('section[aria-label="交付问题记录"]');
    const article = ref => [...(section()?.querySelectorAll('article') ?? [])]
      .find(el => [...el.querySelectorAll('code')].some(code => code.textContent === ref))?.textContent ?? '';
    return { doc, section, article, refresh: () => [...doc.querySelectorAll('button')].find(b => b.textContent === '刷新状态').click() };
  }
  return { origin: server.origin, requests, reply, request, findingsPath, page,
    findings: async id => (await get(findingsPath(id))).items,
    detail: id => get(`/api/deliveries/${id}`) };
}
