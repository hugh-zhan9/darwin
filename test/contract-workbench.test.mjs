import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { Gateway } from '../src/gateway.mjs';
import { Store } from '../src/store.mjs';
import { arr, assertShape, createContractClient, obj } from './helpers/mockllm.mjs';

const ERROR_ENVELOPE = obj({
  error: obj({
    code: 'string',
    message: 'string',
    retryAutomatically: false,
  }),
});

const ASK_SHAPE = obj({
  askId: 'string',
  id: 'string',
  roomId: 'string',
  kind: 'string',
  title: 'string',
  detail: 'string',
  options: arr(obj({
    id: 'string',
    label: 'string',
    'description?': 'string',
  })),
  meta: 'object',
  from: 'string',
  status: 'string',
  version: 'number',
  revision: 'number',
  answer: 'object|null',
  answeredBy: 'string|null',
  answeredAt: 'number|null',
  createdAt: 'number',
  updatedAt: 'number',
});

const CONFLICT_SHAPE = obj({
  conflictId: 'string',
  id: 'string',
  roomId: 'string',
  path: 'string',
  members: arr('string'),
  detail: 'string',
  declaredBy: 'string',
  choice: 'string|null',
  askId: 'string|null',
  resolvedBy: 'string|null',
  resolvedAt: 'number|null',
  createdAt: 'number',
  updatedAt: 'number',
});

async function callMcpToolOverHttp(mcpServer, name, args) {
  const headers = { 'Content-Type': 'application/json' };
  for (const h of mcpServer.headers ?? []) headers[h.name] = h.value;
  const res = await fetch(mcpServer.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: randomUUID(),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  assert.equal(res.status, 200, `MCP HTTP call ${name} failed with ${res.status}`);
  const rpc = await res.json();
  assert.equal(rpc.error, undefined, `MCP RPC error for ${name}: ${JSON.stringify(rpc.error)}`);
  assert.notEqual(rpc.result?.isError, true, `MCP tool error for ${name}: ${JSON.stringify(rpc.result)}`);
  return JSON.parse(rpc.result.content[0].text);
}

/**
 * Boots an isolated, sandboxed WorkbenchServer with temp stateDir and ephemeral
 * loopback port. Returns ONLY public boundary values ({ stateDir, repo }) so
 * every test assertion speaks strictly over HTTP and SSE.
 */
async function bootSandboxedWorkbench(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'darwin-wb-contract-')));
  const repo = join(dir, 'repo');
  const stateDir = join(dir, 'state');
  const assets = join(dir, 'assets');
  mkdirSync(repo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(assets, { recursive: true });
  writeFileSync(join(assets, 'index.html'), '<!doctype html><main>Darwin Workbench</main>');

  const git = args => execFileSync('git', [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgsign=false',
    '-c', 'merge.gpgsign=false',
    '-c', 'user.name=Contract Fixture',
    '-c', 'user.email=contract@example.invalid',
    '-C', repo,
    ...args,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'README.md'), '# Contract Repo\n');
  git(['add', 'README.md']);
  git(['commit', '-qm', 'init']);

  // Bind & close an ephemeral loopback port so sandboxed Hindsight never touches any host daemon.
  const closedStub = createServer().listen(0, '127.0.0.1');
  await once(closedStub, 'listening');
  const closedPort = closedStub.address().port;
  await new Promise(resolve => closedStub.close(resolve));

  const config = {
    ownerOpenId: 'owner',
    botOpenId: 'bot',
    defaultAgent: 'codex',
    projects: { demo: repo },
    stateDir,
    maxConcurrentRuns: 4,
    maxConcurrentPerAgent: 4,
    room2StallMs: 0,
    room2Backends: ['codex', 'claude', 'agy'],
    memory: {
      hindsight: {
        apiUrl: `http://127.0.0.1:${closedPort}`,
        bankId: 'contract-test-bank',
        enabled: false,
        autoRecall: false,
        autoRetain: false,
        timeoutMs: 300,
      },
    },
  };

  const store = new Store(stateDir, config);
  const sessions = new Map();
  const inFlight = new Set();

  const makeAgent = backend => {
    const agent = {
      id: backend,
      label: backend === 'agy' ? 'AGY' : backend === 'claude' ? 'Claude' : 'Codex',
      available: true,
      capabilities: { inspect: true, readOnly: true, steer: true },
      async create(cwd) {
        const prefix = backend === 'codex' ? '' : `${backend}:`;
        const id = prefix + randomUUID();
        const row = { id, cwd, status: { type: 'idle' }, turns: [] };
        sessions.set(id, row);
        return row;
      },
      async read(id) {
        const row = sessions.get(id);
        if (!row) throw new Error(`unknown session ${id}`);
        return row;
      },
      async resume(id) {
        return agent.read(id);
      },
      async list() {
        return { data: [] };
      },
      async start(id, input, accept) {
        const row = await agent.read(id);
        const turn = { id: randomUUID(), status: 'inProgress', cancelled: false, items: [] };
        row.status.type = 'active';
        row.turns.push(turn);
        accept(turn.id, 'input-accepted');
        const prompt = String(input?.[0]?.text ?? '');

        // Execute scripted agent behavior asynchronously using ONLY the real HTTP
        // MCP bridge endpoint handed out by Room2Runner (zero internal DB shortcuts).
        const work = (async () => {
          await new Promise(resolve => setImmediate(resolve));
          if (turn.cancelled) return;
          const ctx = agent.context?.(id);
          const mcpServer = Array.isArray(ctx?.mcpServers) ? ctx.mcpServers[0] : null;
          if (backend === 'agy' && mcpServer && !turn.cancelled) {
            if (prompt.includes('[[CONTRACT:ASK]]')) {
              await callMcpToolOverHttp(mcpServer, 'ask_create', {
                kind: 'question',
                title: '选择缓存失效策略',
                detail: '写后立即删缓存还是延迟双删？',
                options: [
                  { id: 'delete_now', label: '立即删除', description: '简单直接' },
                  { id: 'delayed_double', label: '延迟双删', description: '容忍主从延迟' },
                ],
                allowCustom: false,
              });
            }
            if (prompt.includes('[[CONTRACT:CONFLICT]]')) {
              await callMcpToolOverHttp(mcpServer, 'member_add', {
                name: 'racer-a',
                backend: 'codex',
                workspaceMode: 'worktree',
                brief: '方案 A 实现',
              });
              await callMcpToolOverHttp(mcpServer, 'member_add', {
                name: 'racer-b',
                backend: 'claude',
                workspaceMode: 'worktree',
                brief: '方案 B 实现',
              });
              await callMcpToolOverHttp(mcpServer, 'conflict_declare', {
                path: 'packages/shared/schema.mjs',
                members: ['racer-a', 'racer-b'],
                detail: '两位竞速成员都需要修改 schema 定义',
              });
            }
          }
          if (turn.cancelled) return;
          turn.status = 'completed';
          row.status.type = 'idle';
          await agent.eventHandler?.({ type: 'completed', sessionId: id, runId: turn.id, status: 'completed' });
        })().catch(() => {});
        inFlight.add(work);
        work.finally(() => inFlight.delete(work));
        return turn;
      },
      async interrupt(id, turnId) {
        const row = sessions.get(id);
        const turn = row?.turns.find(item => item.id === turnId) ?? row?.turns.at(-1);
        if (turn) {
          turn.cancelled = true;
          turn.status = 'interrupted';
        }
        if (row) row.status.type = 'idle';
      },
      async respond() {},
      forget() {},
      async unsubscribe() {},
      close() {},
    };
    return agent;
  };

  const agents = ['codex', 'claude', 'agy'].map(makeAgent);
  const gateway = new Gateway({ config, store, agents, log() {} });
  // Keep discovery sandboxed from host PATH / user HOME so refresh is fast and deterministic.
  gateway.management.sessions.discovery.env = { HOME: dir, PATH: '' };
  gateway.management.sessions.discovery.probe = async () => ({ stdout: '1.0.0' });

  const server = new WorkbenchServer({ gateway, assets, port: 0, heartbeatMs: 60_000 });
  await server.start();

  t.after(async () => {
    try {
      await Promise.allSettled([...inFlight]);
      await server.close();
      gateway.runs.close();
      await gateway.close();
      await gateway.idle();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Return ONLY public filesystem/bootstrap pointers — never expose internal server/DB handles.
  return { stateDir, repo };
}

async function pairFromStateDir(stateDir) {
  const descriptor = JSON.parse(readFileSync(join(stateDir, 'workbench.json'), 'utf8'));
  assertShape(descriptor, obj({
    version: 1,
    pid: 'number',
    origin: 'string',
    bootstrap: 'string',
    instance: 'string',
  }), 'workbench.json bootstrap descriptor');

  const client = createContractClient(descriptor.origin);
  const ticketRes = (await client.post('/api/tickets', undefined, {
    headers: { Authorization: `Bearer ${descriptor.bootstrap}`, Origin: null },
  })).want(200).obj();
  assertShape(ticketRes, obj({ url: 'string' }), 'POST /api/tickets');

  const ticket = new URLSearchParams(new URL(ticketRes.url).hash.slice(1)).get('ticket');
  assert.ok(ticket, 'expected ticket query param in pairing URL hash');

  const pairRes = (await client.post('/api/pair', { ticket })).want(200);
  const pairBody = pairRes.obj();
  assertShape(pairBody, obj({ csrf: 'string' }), 'POST /api/pair');

  const setCookie = Array.isArray(pairRes.headers['set-cookie'])
    ? pairRes.headers['set-cookie'][0]
    : pairRes.headers['set-cookie'];
  assert.ok(setCookie, 'POST /api/pair must set session cookie');
  assert.match(setCookie, /^god_workbench=[^;]+; Path=\/; HttpOnly; SameSite=Strict$/);
  const cookie = setCookie.split(';')[0];

  client.setAuth({ cookie, csrf: pairBody.csrf });
  return { client, descriptor, ticket, cookie, csrf: pairBody.csrf };
}

test('Workbench auth bootstrap, session cookie lifecycle, CSRF/Origin/Host fail-closed boundaries, and error envelopes', { timeout: 10_000 }, async t => {
  const { stateDir } = await bootSandboxedWorkbench(t);
  const descriptor = JSON.parse(readFileSync(join(stateDir, 'workbench.json'), 'utf8'));
  const anon = createContractClient(descriptor.origin);

  // Static UI entry loads without credentials and never exposes bootstrap secret.
  const ui = (await anon.get('/')).want(200);
  assert.equal(ui.headers['cache-control'], 'no-store');
  assert.equal(ui.headers['x-content-type-options'], 'nosniff');
  assert.match(ui.headers['content-security-policy'] ?? '', /default-src 'self'/);
  assert.equal(ui.text.includes(descriptor.bootstrap), false);

  // Unauthenticated API endpoints fail closed with 401 and strict error envelope.
  for (const path of ['/api/session', '/api/projects', '/api/agents', '/api/rooms/v2/playbooks', '/api/events']) {
    const res = (await anon.get(path)).want(401);
    const body = res.obj();
    assertShape(body, ERROR_ENVELOPE, `GET ${path} 401`);
    assert.equal(body.error.code, 'pair_required');
  }

  // Ticket issuance rejects missing/wrong bearer token and browser Origin header.
  assert.equal(
    (await anon.post('/api/tickets', undefined, { headers: { Origin: null } })).want(401).obj().error.code,
    'pair_required',
  );
  assert.equal(
    (await anon.post('/api/tickets', undefined, { headers: { Authorization: 'Bearer wrong-token', Origin: null } })).want(401).obj().error.code,
    'pair_required',
  );
  assert.equal(
    (await anon.post('/api/tickets', undefined, { headers: { Authorization: `Bearer ${descriptor.bootstrap}`, Origin: descriptor.origin } })).want(401).obj().error.code,
    'pair_required',
  );

  // Pair cleanly using bootstrap descriptor.
  const { client, ticket, csrf } = await pairFromStateDir(stateDir);

  // One-time ticket replay is rejected (401 pair_expired).
  const replay = (await anon.post('/api/pair', { ticket })).want(401).obj();
  assertShape(replay, ERROR_ENVELOPE, 'ticket replay');
  assert.equal(replay.error.code, 'pair_expired');

  // Pairing without Origin fails closed with 403 invalid_origin.
  const noOriginPair = (await anon.post('/api/pair', { ticket: 'any' }, { headers: { Origin: null } })).want(403).obj();
  assertShape(noOriginPair, ERROR_ENVELOPE, 'pair missing origin');
  assert.equal(noOriginPair.error.code, 'invalid_origin');

  // DNS rebinding Host mismatch -> 403 invalid_host.
  const badHost = (await client.get('/api/session', { headers: { Host: 'attacker.example' } })).want(403).obj();
  assertShape(badHost, ERROR_ENVELOPE, 'bad host');
  assert.equal(badHost.error.code, 'invalid_host');

  // Cross-origin, cross-site, missing CSRF, wrong CSRF on POST -> 403.
  for (const [label, headers, expectedCode] of [
    ['cross-origin', { Origin: 'https://attacker.example', 'X-God-Csrf': csrf }, 'invalid_origin'],
    ['cross-site sec-fetch', { Origin: descriptor.origin, 'X-God-Csrf': csrf, 'Sec-Fetch-Site': 'cross-site' }, 'invalid_origin'],
    ['missing origin on POST', { Origin: null, 'X-God-Csrf': csrf }, 'csrf'],
    ['missing csrf', { Origin: descriptor.origin, 'X-God-Csrf': null }, 'csrf'],
    ['wrong csrf', { Origin: descriptor.origin, 'X-God-Csrf': 'invalid-csrf-token' }, 'csrf'],
  ]) {
    const res = (await client.post('/api/agents/discovery/refresh', {}, { headers })).want(403).obj();
    assertShape(res, ERROR_ENVELOPE, label);
    assert.equal(res.error.code, expectedCode, label);
  }

  // Content-Type, invalid JSON, unsupported HTTP method, and unknown route fail closed.
  assert.equal(
    (await client.request('POST', '/api/agents/discovery/refresh', {
      headers: { 'Content-Type': 'text/plain' },
      rawBody: '{}',
    })).want(415).obj().error.code,
    'invalid_content_type',
  );
  assert.equal(
    (await client.request('POST', '/api/agents/discovery/refresh', {
      headers: { 'Content-Type': 'application/json' },
      rawBody: '{malformed',
    })).want(400).obj().error.code,
    'invalid_json',
  );
  assert.equal((await client.del('/api/projects')).want(405).obj().error.code, 'method_not_allowed');
  assert.equal((await client.get('/api/does-not-exist')).want(404).obj().error.code, 'not_found');
});

test('Workbench session/health, projects, race playbook, and agents/discovery (including agy) JSON shape contracts', { timeout: 10_000 }, async t => {
  const { stateDir, repo } = await bootSandboxedWorkbench(t);
  const { client, csrf } = await pairFromStateDir(stateDir);

  // Session / health cursor endpoint
  const session = (await client.get('/api/session')).want(200).obj();
  assertShape(session, obj({ csrf, eventCursor: 'number' }), 'GET /api/session');

  // Channels & memory status endpoints
  const channels = (await client.get('/api/channels')).want(200).obj();
  assertShape(channels, obj({
    channels: arr(obj({
      id: 'string',
      name: 'string',
      implemented: 'bool',
      enabled: 'bool',
      configured: 'bool',
      status: 'string',
      protocol: 'string',
      capabilities: 'object',
    })),
  }), 'GET /api/channels');

  const memoryStatus = (await client.get('/api/memory/status')).want(200).obj();
  assertShape(memoryStatus, obj({
    online: false,
    latencyMs: 'number',
    banks: 'array',
    bankFacts: 'object',
    projectOverrides: 'object',
    projects: obj({
      demo: obj({
        enabled: false,
        bankId: 'contract-test-bank',
        autoRecall: false,
        autoRetain: false,
        tag: 'project:demo',
      }),
    }),
  }), 'GET /api/memory/status');

  // Projects contract
  const projects = (await client.get('/api/projects')).want(200).obj();
  assertShape(projects, obj({
    defaultRoot: 'string',
    sources: 'array',
    projects: arr(obj({
      id: 'string',
    })),
  }), 'GET /api/projects');
  assert.ok(projects.projects.some(p => p.id === 'demo'), 'expected registered demo project');

  // Playbooks contract — verify race playbook shape explicitly
  const playbooksBody = (await client.get('/api/rooms/v2/playbooks')).want(200).obj();
  assertShape(playbooksBody, obj({
    playbooks: arr(obj({
      id: 'string',
      name: 'string',
      guidance: 'string',
      completionPolicy: obj({ requireVerifier: 'bool' }),
      suggestedRoster: arr(obj({
        name: 'string',
        role: 'string',
        workspaceMode: 'string',
        brief: 'string',
      })),
    })),
  }), 'GET /api/rooms/v2/playbooks');

  const race = playbooksBody.playbooks.find(p => p.id === 'race');
  assert.ok(race, 'expected race playbook in /api/rooms/v2/playbooks');
  assertShape(race, obj({
    id: 'race',
    completionPolicy: obj({ requireVerifier: true }),
    suggestedRoster: arr(obj({ name: 'string', role: 'string', workspaceMode: 'string', brief: 'string' })),
  }), 'race playbook');
  assert.deepEqual(
    race.suggestedRoster.map(m => [m.name, m.role, m.workspaceMode]),
    [
      ['racer-a', 'worker', 'worktree'],
      ['racer-b', 'worker', 'worktree'],
      ['verifier', 'verifier', 'inherit'],
    ],
  );

  // Agents capability shape including agy
  const BACKEND_SHAPE = obj({
    id: 'string',
    label: 'string',
    available: 'bool',
    authentication: 'string',
    installed: 'string',
    connection: 'string',
    version: 'string|null',
    reason: 'string|null',
    domains: obj({
      room2: 'bool',
      project: 'bool',
      automation: 'bool',
      bugWatch: 'bool',
    }),
  });
  const agents = (await client.get('/api/agents')).want(200).obj();
  assertShape(agents, obj({
    defaultAgent: 'string',
    observedAt: 'number|null',
    backends: arr(BACKEND_SHAPE),
  }), 'GET /api/agents');

  const agy = agents.backends.find(b => b.id === 'agy');
  assert.ok(agy, 'expected agy backend in /api/agents');
  assertShape(agy, obj({
    id: 'agy',
    label: 'AGY',
    available: true,
    connection: 'ready',
    domains: obj({ room2: true, project: true, automation: true, bugWatch: true }),
  }), 'agy capability shape');

  // Agents discovery list & refresh contract
  const discoveryBefore = (await client.get('/api/agents/discovery')).want(200).obj();
  assertShape(discoveryBefore, obj({
    instances: 'array',
    observedAt: null,
    backends: arr(BACKEND_SHAPE),
  }), 'GET /api/agents/discovery');

  // Refresh rejects unexpected config body fields
  assert.equal(
    (await client.post('/api/agents/discovery/refresh', { extra: true })).want(400).obj().error.code,
    'invalid_request',
  );

  const discoveryAfter = (await client.post('/api/agents/discovery/refresh', {})).want(200).obj();
  assertShape(discoveryAfter, obj({
    instances: arr(obj({
      id: 'string',
      backend: 'string',
      kind: 'string',
      source: 'string',
      selected: 'bool',
      installed: 'string',
      version: 'string|null',
      reason: 'string',
      connection: 'string',
      authentication: 'string',
      capabilities: 'object',
    })),
    observedAt: 'number',
    backends: arr(BACKEND_SHAPE),
  }), 'POST /api/agents/discovery/refresh');
  // Discovery must never expose private host filesystem paths (profileRoot/executable).
  assert.doesNotMatch(JSON.stringify(discoveryAfter), /"(?:profileRoot|executable)"/);
  assert.ok(repo.length > 0);
});

test('room2 full black-box HTTP/SSE contract: start, SSE delivery, asks CAS, /gate, conflicts/resolve, update_budget, cancel', { timeout: 15_000 }, async t => {
  const { stateDir, repo } = await bootSandboxedWorkbench(t);
  const { client } = await pairFromStateDir(stateDir);

  const { eventCursor } = (await client.get('/api/session')).want(200).obj();
  const sse = await client.openSse(`/api/events?after=${eventCursor}`);
  t.after(() => sse.close());
  await sse.waitFor(0, 'ready', { timeoutMs: 3000, what: 'SSE ready' });

  // 1. Start room2 with race playbook, explicit budget, and orchestrate_only coordinatorPolicy
  const startMark = sse.mark();
  const startKey = randomUUID();
  const startPayload = {
    projectId: 'demo',
    directory: repo,
    title: 'Black-box Room2 Contract',
    goal: '[[CONTRACT:ASK]] 黑盒契约端到端验证',
    playbookId: 'race',
    coordinatorBackend: 'agy',
    notifyFeishu: false,
    budget: { maxHops: 12, maxTurns: 25, maxTokens: 200_000, maxCostUsd: 5 },
    coordinatorMode: 'orchestrate_only',
    allowGitMerge: false,
    requestKey: startKey,
  };

  // Unknown field on start fails closed with 400
  assert.equal(
    (await client.post('/api/rooms/v2/start', { ...startPayload, bogusField: 1 })).want(400).obj().error.code,
    'invalid_request',
  );

  const started = (await client.post('/api/rooms/v2/start', startPayload)).want(200).obj();
  assertShape(started, obj({
    deliveryId: 'string',
    roomId: 'string',
    state: 'active',
    created: true,
  }), 'POST /api/rooms/v2/start');
  const { deliveryId } = started;

  // Idempotent replay with same requestKey returns created: false and same deliveryId
  const replayed = (await client.post('/api/rooms/v2/start', startPayload)).want(200).obj();
  assert.equal(replayed.deliveryId, deliveryId);
  assert.equal(replayed.created, false);

  // Confirm SSE delivers a change frame for this deliveryId
  const changeEv = await sse.waitFor(
    startMark,
    ev => ev.event === 'change' && ev.json?.deliveryId === deliveryId,
    { timeoutMs: 5000, what: 'room2 start change event' },
  );
  assert.ok(changeEv.id, 'SSE change event should carry monotonic id');
  assertShape(changeEv.json, obj({ deliveryId }), 'SSE change frame payload');

  // Wait via SSE until the agy coordinator opens the versioned question Ask through the real MCP HTTP bridge
  let openAsks = [];
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const waitMark = sse.mark();
    const listed = (await client.get(`/api/deliveries/${deliveryId}/room2/asks?status=open&kind=question`)).want(200).obj();
    assertShape(listed, obj({ asks: arr(ASK_SHAPE) }), 'GET /room2/asks');
    if (listed.asks.length > 0) {
      openAsks = listed.asks;
      break;
    }
    await sse.waitFor(waitMark, ev => ev.event === 'change' && ev.json?.deliveryId === deliveryId, {
      timeoutMs: Math.max(200, deadline - Date.now()),
      what: 'open question ask change',
    });
  }
  assert.equal(openAsks.length, 1, 'expected coordinator to open 1 question Ask via MCP');
  const questionAsk = openAsks[0];
  assertShape(questionAsk, obj({
    kind: 'question',
    status: 'open',
    version: 1,
    revision: 1,
    from: 'coordinator',
  }), 'open question Ask');

  // Verify room2 status & delivery detail JSON shapes over HTTP
  const roomStatus = (await client.get(`/api/deliveries/${deliveryId}/room2`)).want(200).obj();
  assertShape(roomStatus, obj({
    roomId: deliveryId,
    state: 'active',
    budget: obj({ maxHops: 12, maxTurns: 25, maxTokens: 200_000, maxCostUsd: 5 }),
    usage: obj({ hops: 'number', turns: 'number', tokens: 'number', costUsd: 'number' }),
    budgetState: 'object|null',
    coordinatorPolicy: obj({ mode: 'orchestrate_only', allowGitMerge: false }),
    asks: arr(ASK_SHAPE),
    conflicts: arr(CONFLICT_SHAPE),
    lessons: 'array',
    members: arr(obj({
      name: 'string',
      role: 'string',
      backend: 'string',
      state: 'string',
      workspaceMode: 'string',
      activity: 'object|null',
    })),
  }), 'GET /api/deliveries/:id/room2');

  const deliveryView = (await client.get(`/api/deliveries/${deliveryId}`)).want(200).obj();
  assertShape(deliveryView, obj({
    id: deliveryId,
    executionMode: 'room/v2',
    playbookId: 'race',
    completionPolicy: obj({ requireVerifier: true }),
    coordinatorPolicy: obj({ mode: 'orchestrate_only', allowGitMerge: false }),
    budget: obj({ maxHops: 12, maxTurns: 25, maxTokens: 200_000, maxCostUsd: 5 }),
  }), 'GET /api/deliveries/:id');

  // 2. Versioned Ask CAS contract (GET filter validation + POST 400 / 409 / 200 / 409 replay)
  assert.equal(
    (await client.get(`/api/deliveries/${deliveryId}/room2/asks?unknownFilter=1`)).want(400).obj().error.code,
    'invalid_request',
  );
  const answerPath = `/api/deliveries/${deliveryId}/room2/asks/${questionAsk.askId}/answer`;
  // Missing expectedVersion -> 400
  assert.equal(
    (await client.post(answerPath, { choice: 'delete_now' })).want(400).obj().error.code,
    'invalid_ask_version',
  );
  // Unknown field -> 400
  assert.equal(
    (await client.post(answerPath, { expectedVersion: 1, choice: 'delete_now', unknownField: true })).want(400).obj().error.code,
    'invalid_request',
  );
  // Unknown choice -> 400
  assert.equal(
    (await client.post(answerPath, { expectedVersion: 1, choice: 'nonexistent_choice' })).want(400).obj().error.code,
    'invalid_ask_answer',
  );
  // Free text when allowCustom=false -> 400
  assert.equal(
    (await client.post(answerPath, { expectedVersion: 1, text: '自定义回答' })).want(400).obj().error.code,
    'invalid_ask_answer',
  );
  // Stale expectedVersion -> 409
  const staleAsk = (await client.post(answerPath, { expectedVersion: 99, choice: 'delete_now' })).want(409).obj();
  assertShape(staleAsk, ERROR_ENVELOPE, 'stale ask 409');
  assert.equal(staleAsk.error.code, 'ask_stale');

  // Valid CAS answer -> 200, version advances 1 -> 2, SSE emits change
  const askAnswerMark = sse.mark();
  const answered = (await client.post(answerPath, { expectedVersion: 1, choice: 'delete_now' })).want(200).obj();
  assertShape(answered, obj({
    ask: obj({
      askId: questionAsk.askId,
      status: 'answered',
      version: 2,
      answeredBy: 'user',
      answer: obj({ choice: 'delete_now' }),
    }),
    delivery: obj({ id: deliveryId, state: 'running' }),
  }), 'POST /room2/asks/:id/answer');
  await sse.waitFor(askAnswerMark, ev => ev.event === 'change' && ev.json?.deliveryId === deliveryId, {
    timeoutMs: 3000,
    what: 'ask answered SSE change',
  });

  // Replay after answer (old version OR new version) -> 409 ask_stale
  assert.equal(
    (await client.post(answerPath, { expectedVersion: 1, choice: 'delayed_double' })).want(409).obj().error.code,
    'ask_stale',
  );
  assert.equal(
    (await client.post(answerPath, { expectedVersion: 2, choice: 'delayed_double' })).want(409).obj().error.code,
    'ask_stale',
  );

  // 3. Coordinator /gate HTTP allow/deny contract
  const gatePath = `/api/deliveries/${deliveryId}/room2/gate`;
  const GATE_SHAPE = obj({
    decision: 'string',
    reason: 'string',
    tool: 'string',
    role: 'coordinator',
    mode: 'orchestrate_only',
  });

  // Unknown field on /gate -> 400
  assert.equal(
    (await client.post(gatePath, { tool_name: 'Read', badField: 1 })).want(400).obj().error.code,
    'invalid_request',
  );

  // Allowed read-only tools & safe shell commands
  for (const payload of [
    { tool_name: 'Read', tool_input: { file_path: 'README.md' } },
    { tool_name: 'read_file', tool_input: { Path: 'README.md' } },
    { tool_name: 'mcp__room2__board_post', tool_input: { text: 'update' } },
    { tool_name: 'Bash', tool_input: { command: 'git status --short' } },
    { tool_name: 'Bash', tool_input: { command: "sed -n '1,10p' README.md" } },
  ]) {
    const res = (await client.post(gatePath, payload)).want(200).obj();
    assertShape(res, GATE_SHAPE, `gate allow ${JSON.stringify(payload)}`);
    assert.equal(res.decision, 'allow', `expected allow for ${JSON.stringify(payload)}, got ${res.reason}`);
  }

  // Denied write tools, heredoc, sed -n 1w, redirection, git merge, ask_answer
  for (const payload of [
    { tool_name: 'Write', tool_input: { file_path: 'hack.mjs', content: 'x' } },
    { tool_name: 'Edit', tool_input: { file_path: 'README.md' } },
    { tool_name: 'ask_answer', tool_input: { askId: questionAsk.askId, choice: 'delete_now' } },
    { tool_name: 'Bash', tool_input: { command: 'echo hack > README.md' } },
    { tool_name: 'Bash', tool_input: { command: 'cat <<EOF\nhello\nEOF' } },
    { tool_name: 'Bash', tool_input: { command: "sed -n '1w hacked.txt' README.md" } },
    { tool_name: 'Bash', tool_input: { command: 'git merge feature-branch' } },
    { tool_name: '', tool_input: {} },
  ]) {
    const res = (await client.post(gatePath, payload)).want(200).obj();
    assertShape(res, GATE_SHAPE, `gate deny ${JSON.stringify(payload)}`);
    assert.equal(res.decision, 'deny', `expected deny for ${JSON.stringify(payload)}`);
  }

  // 4. Conflicts declaration (triggered via board message -> agy coordinator MCP) + /conflicts/resolve HTTP contract
  const conflictMark = sse.mark();
  const posted = (await client.post(`/api/deliveries/${deliveryId}/room2/messages`, {
    text: '@coordinator [[CONTRACT:CONFLICT]] 请声明共享文件冲突',
    requestKey: randomUUID(),
  })).want(200).obj();
  assertShape(posted, obj({ id: 'string', seq: 'number', woken: 'array', queued: 'array' }), 'POST /room2/messages');

  // Verify board pagination HTTP contract (GET /room2/messages + unknown query rejection)
  assert.equal(
    (await client.get(`/api/deliveries/${deliveryId}/room2/messages?badParam=1`)).want(400).obj().error.code,
    'invalid_request',
  );
  const page1 = (await client.get(`/api/deliveries/${deliveryId}/room2/messages?afterSeq=0&limit=1`)).want(200).obj();
  assertShape(page1, obj({
    messages: arr(obj({ id: 'string', seq: 'number', senderKind: 'string', senderName: 'string', kind: 'string', body: 'string', mentions: arr('string') })),
    nextCursor: 'number|null',
  }), 'GET /room2/messages page 1');
  assert.equal(page1.messages.length, 1);

  let conflict = null;
  const conflictDeadline = Date.now() + 5000;
  while (Date.now() < conflictDeadline) {
    const waitMark = sse.mark();
    const status = (await client.get(`/api/deliveries/${deliveryId}/room2`)).want(200).obj();
    if (status.conflicts.length > 0) {
      conflict = status.conflicts[0];
      break;
    }
    await sse.waitFor(waitMark, ev => ev.event === 'change' && ev.json?.deliveryId === deliveryId, {
      timeoutMs: Math.max(200, conflictDeadline - Date.now()),
      what: 'conflict declaration change',
    });
  }
  assert.ok(conflict, 'expected coordinator to declare shared-path conflict');
  assertShape(conflict, CONFLICT_SHAPE, 'declared conflict');
  assert.equal(conflict.path, 'packages/shared/schema.mjs');
  assert.deepEqual(conflict.members, ['racer-a', 'racer-b']);
  assert.equal(conflict.choice, null);
  assert.ok(sse.since(conflictMark).some(ev => ev.event === 'change' && ev.json?.deliveryId === deliveryId));

  const resolvePath = `/api/deliveries/${deliveryId}/room2/conflicts/resolve`;
  // Reject unknown field (400), invalid choice (400), and stale version (409)
  assert.equal(
    (await client.post(resolvePath, { conflictId: conflict.conflictId, choice: 'ignore', badKey: 1 })).want(400).obj().error.code,
    'invalid_request',
  );
  assert.equal(
    (await client.post(resolvePath, { conflictId: conflict.conflictId, choice: 'merge_both', expectedVersion: 1 })).want(400).obj().error.code,
    'invalid_conflict_choice',
  );
  assert.equal(
    (await client.post(resolvePath, { conflictId: conflict.conflictId, choice: 'first:racer-a', expectedVersion: 99 })).want(409).obj().error.code,
    'ask_stale',
  );

  // Resolve conflict cleanly
  const resolved = (await client.post(resolvePath, {
    conflictId: conflict.conflictId,
    choice: 'first:racer-a',
    expectedVersion: 1,
  })).want(200).obj();
  assertShape(resolved, obj({
    conflict: obj({
      conflictId: conflict.conflictId,
      choice: 'first:racer-a',
      resolvedBy: 'user',
      resolvedAt: 'number',
    }),
    ask: obj({
      kind: 'conflict',
      status: 'answered',
      version: 2,
    }),
    delivery: obj({ id: deliveryId }),
  }), 'POST /room2/conflicts/resolve');

  // Re-resolving already resolved conflict fails closed with 409 conflict_stale
  assert.equal(
    (await client.post(resolvePath, { conflictId: conflict.conflictId, choice: 'ignore' })).want(409).obj().error.code,
    'conflict_stale',
  );

  // 5. update_budget HTTP contract
  const actionsPath = `/api/deliveries/${deliveryId}/room2/actions`;
  assert.equal(
    (await client.post(actionsPath, { action: 'update_budget', budget: { maxTurns: 0 } })).want(400).obj().error.code,
    'invalid_budget',
  );
  assert.equal(
    (await client.post(actionsPath, { action: 'update_budget', budget: { unknownCap: 10 } })).want(400).obj().error.code,
    'invalid_budget',
  );

  const budgetMark = sse.mark();
  const updatedBudget = (await client.post(actionsPath, {
    action: 'update_budget',
    budget: { maxHops: 30, maxTurns: 60, maxCostUsd: 15.5 },
  })).want(200).obj();
  assertShape(updatedBudget, obj({
    budget: obj({ maxHops: 30, maxTurns: 60, maxTokens: 200_000, maxCostUsd: 15.5 }),
    delivery: obj({
      id: deliveryId,
      budget: obj({ maxHops: 30, maxTurns: 60, maxTokens: 200_000, maxCostUsd: 15.5 }),
    }),
  }), 'update_budget');
  await sse.waitFor(budgetMark, ev => ev.event === 'change' && ev.json?.deliveryId === deliveryId, {
    timeoutMs: 3000,
    what: 'budget update SSE change',
  });
  const roomAfterBudget = (await client.get(`/api/deliveries/${deliveryId}/room2`)).want(200).obj();
  assert.deepEqual(roomAfterBudget.budget, { maxHops: 30, maxTurns: 60, maxTokens: 200_000, maxCostUsd: 15.5 });

  // 6. cancel lifecycle + post-cancel write rejection
  const cancelMark = sse.mark();
  const cancelled = (await client.post(actionsPath, { action: 'cancel' })).want(200).obj();
  assertShape(cancelled, obj({
    id: deliveryId,
    state: 'cancelled',
    room: obj({ roomId: deliveryId, state: 'cancelled' }),
  }), 'cancel room2');
  await sse.waitFor(cancelMark, ev => ev.event === 'change' && ev.json?.deliveryId === deliveryId, {
    timeoutMs: 3000,
    what: 'room cancel SSE change',
  });

  const finalRoom = (await client.get(`/api/deliveries/${deliveryId}/room2`)).want(200).obj();
  assert.equal(finalRoom.state, 'cancelled');
  assert.equal(
    (await client.post(`/api/deliveries/${deliveryId}/room2/messages`, { text: 'after cancel', requestKey: randomUUID() })).want(409).obj().error.code,
    'room_cancelled',
  );
  assert.equal(
    (await client.post(actionsPath, { action: 'update_budget', budget: { maxTurns: 99 } })).want(409).obj().error.code,
    'room_cancelled',
  );
});
