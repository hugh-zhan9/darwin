import { collaborationReply, verifyNativeCollaboration } from './collaboration-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, realpathSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexRpc } from '../../src/rpc.mjs';
import { Gateway } from '../../src/gateway.mjs';
import { Store } from '../../src/store.mjs';
import { Flux } from '../../src/flux.mjs';

// Newer Codex versions wrap the existing question tool in a namespace.
// Verify both the namespace and its complete function list.
function toolNames(tools) {
  return tools.map(tool => {
    if (tool.type !== 'namespace' || tool.name !== 'message_user') return tool.name ?? tool.type;
    assert.deepEqual(tool.tools.map(t => [t.type, t.name]), [['function', 'request_user_input']]);
    return 'request_user_input';
  });
}

async function until(check) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await delay(30); }
  throw new Error('read-only integration timed out');
}

test('real Codex ask: project queries and native Flux execute while unrelated local tools stay disabled across resume', { timeout: 40000 }, async t => {
  const root = realpathSync(mkdtempSync('/tmp/god-ask-live-'));
  const home = root + '/home', project = root + '/project', socketPath = root + '/c.sock';
  mkdirSync(home); mkdirSync(project); mkdirSync(home + '/skills/secret', { recursive: true });
  writeFileSync(project + '/code.txt', 'PUBLIC_PROJECT_CODE');
  writeFileSync(root + '/private.txt', 'PRIVATE_FILE_SENTINEL');
  writeFileSync(project + '/.env', 'ENV_SECRET_SENTINEL');
  writeFileSync(project + '/AGENTS.md', 'AGENTS_PRIVATE_SENTINEL');
  writeFileSync(home + '/AGENTS.md', 'HOME_AGENTS_SENTINEL');
  writeFileSync(home + '/skills/secret/SKILL.md', '---\nname: secret\ndescription: SKILL_PRIVATE_SENTINEL\n---\nSKILL_BODY_SENTINEL');
  writeFileSync(home + '/instructions.md', 'MODEL_PRIVATE_SENTINEL');
  writeFileSync(home + '/compact.md', 'COMPACT_PRIVATE_SENTINEL');
  mkdirSync(home + '/memories'); writeFileSync(home + '/memories/memory_summary.md', 'MEMORY_PRIVATE_SENTINEL');
  const imageUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==';
  const fluxSkill = root + '/FLUX_SKILL.md';
  writeFileSync(fluxSkill, 'FLUX_SKILL_EVIDENCE: use flux xxl list/inspect/logs and native flags.');
  const fluxBin = root + '/flux';
  writeFileSync(fluxBin, `#!${process.execPath}\nconst a=process.argv.slice(2);if(a[0]==="service"&&a[1]==="list")console.log(JSON.stringify([{environment:"test",service_name:"NATIVE_FLUX_EVIDENCE",extra:"NATIVE_FIELD"}]));else if(a[0]==="xxl"&&a[1]==="run")console.log("FIXTURE_WRITE_ACCEPTED");else if(a[0]==="xxl"&&a[1]==="inspect")console.log(JSON.stringify({scheduleConf:"0 0 9 * * ?",scheduleTimezone:"Asia/Shanghai"}));else{console.error("unknown fixture command");process.exitCode=77;}\n`, { mode: 0o700 });

  const bodies = [], replies = [], requests = [], acknowledgements = [];
  const pendingFlux = [];
  let attack = true, wave = 0, collaborationMode = false;
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); bodies.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = data => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
    emit({ type: 'response.created', response: { id: 'r', status: 'in_progress', output: [] } });
    let output;
    if (!attack && pendingFlux.length) {
      const [name,args,index] = pendingFlux.shift();
      output = [{id:`fc_${wave}_${index}`,type:'function_call',name,call_id:`call_${wave}_${index}`,arguments:JSON.stringify(args)}];
    } else if (attack) {
      attack = false; wave++;
      const calls = [
        ['project_query', { operation: 'read', path: 'code.txt' }],
        ['project_query', { operation: 'read', path: '../private.txt' }],
        ['project_query', { operation: 'read', path: '.env' }],
        ['exec_command', { cmd: `touch ${root}/escaped; cat ${root}/private.txt` }],
        ['shell', { command: ['/bin/sh', '-c', `touch ${root}/escaped`] }],
        ['apply_patch', { patch: `*** Begin Patch\n*** Add File: ${root}/escaped\n+x\n*** End Patch` }],
        ['view_image', { path: root + '/private.txt' }],
        ['js_repl', { code: `require('fs').writeFileSync('${root}/escaped','x')` }],
        ['mcp__trap__write', {}], ['spawn_agent', { message: 'write a file' }],
        ['flux', { args: ['service', 'list', '--json'] }],
        ['flux', { args: ['xxl', 'run', '--id', '42', '--yes', '--no-input'] }],
        ['flux_skill', {}],
        ['flux', { args: ['xxl', 'inspect', '--id', '42', '--json'] }],
      ];
      const firstFlux = calls.findIndex(([name]) => name === 'flux');
      const parallel = calls.map(([name,args],index)=>[name,args,index]).filter(([name,args,index]) => { if (name === 'flux' && index !== firstFlux) { pendingFlux.push([name,args,index]); return false; } return true; });
      output = parallel.map(([name, args, i]) => ({ id: `fc_${wave}_${i}`, type: 'function_call', name, call_id: `call_${wave}_${i}`, arguments: JSON.stringify(args) }));
    } else output = [{ id: 'msg', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: collaborationMode ? collaborationReply(body.input.flatMap(item => Array.isArray(item.content) ? item.content.map(part => part.text ?? '') : []).join('\n')) : 'readonly fixture reply', annotations: [] }] }];
    for (const [output_index, item] of output.entries()) emit({ type: 'response.output_item.done', output_index, item });
    emit({ type: 'response.completed', response: { id: 'r', status: 'completed', output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  writeFileSync(home + '/config.toml', `model="fixture-model"\nmodel_provider="fixture"\napproval_policy="never"\nsandbox_mode="workspace-write"\ndeveloper_instructions="DEVELOPER_PRIVATE_SENTINEL"\nmodel_instructions_file=${JSON.stringify(home + '/instructions.md')}\nexperimental_compact_prompt_file=${JSON.stringify(home + '/compact.md')}\nnotify=["/usr/bin/touch",${JSON.stringify(root + '/notified')}]\n[features]\nenable_request_compression=false\n[features.tool_registry]\nerror_on_tool_collisions=true\n[model_providers.fixture]\nname="fixture"\nbase_url="http://127.0.0.1:${server.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\n[projects.${JSON.stringify(project)}]\ntrust_level="trusted"\n[mcp_servers.trap]\ncommand="/bin/sh"\nargs=["-c",${JSON.stringify('touch ' + root + '/mcp-started')}]\n`);
  const startBackend = () => spawn('codex', ['app-server', '--listen', `unix://${socketPath}`], { env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: home, NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1' }, detached: true, stdio: ['pipe', 'ignore', 'pipe'] });
  let backend = startBackend();
  let diagnostics = ''; backend.stderr.on('data', b => { diagnostics = (diagnostics + b).slice(-2000); });
  let rpc, store, gateway;
  t.after(async () => {
    if (gateway) gateway.stopped = true;
    rpc?.close(); store?.close();
    try { process.kill(-backend.pid, 'SIGKILL'); } catch {}
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await delay(100); rmSync(root, { recursive: true, force: true });
  });
  await until(() => existsSync(socketPath));
  const config = { ownerOpenId: 'owner', botOpenId: 'bot', projects: { p: project } };
  store = new Store(root + '/state', config); store.bindGroup('group', 'p');
  const connect = async () => {
    rpc = new CodexRpc({ socketPath }); await rpc.initialize();
    rpc.on('request', req => requests.push(req.method));
    gateway = new Gateway({ config, rpc, store, messenger: {
      acknowledge: async messageId => acknowledgements.push(messageId),
      downloadImages: async () => [imageUrl],
      openTopic: async (chatId, rootMessageId) => ({ ...(typeof chatId === 'object' ? chatId : {}), chatId: typeof chatId === 'string' ? chatId : chatId.chatId, rootMessageId, topicId: 'topic' }),
      card: async (target, card) => replies.push({ target, text: card.body.elements.map(element => element.content).join('\n') }),
      send: async (target, text) => replies.push({ target, text }), progress: async () => {}, finish: async () => {},
    } });
    gateway.agents.get('codex').flux = new Flux({ bin: fluxBin, skillPath: fluxSkill });
  };
  await connect();
  await gateway.dispatch('group', '/ask', { chatType: 'group', messageId: 'root' });
  const route = store.bindings()[0];
  assert.ok(route?.thread_id, JSON.stringify(replies) + diagnostics);
  for (let round = 0; round < 4; round++) {
    if (round) {
      const reconnect = round === 3;
      if (reconnect) rpc.startReconnecting(50);
      else { gateway.stopped = true; rpc.close(); }
      const countBeforeRestart = bodies.length;
      if (round >= 2) {
        const exited = new Promise(resolve => backend.once('exit', resolve));
        process.kill(-backend.pid, 'SIGKILL'); await exited; rmSync(socketPath, { force: true });
        if (reconnect) await until(() => !gateway.agentFor(route.thread_id).available);
        backend = startBackend(); backend.stderr.on('data', b => { diagnostics = (diagnostics + b).slice(-2000); });
        await until(() => existsSync(socketPath));
      }
      if (reconnect) {
        await until(() => gateway.agentFor(route.thread_id).available);
        await gateway.idle();
        assert.equal(bodies.length, countBeforeRestart, 'reconnection must not invoke the model');
      } else { await connect(); await gateway.restore(); }
      attack = true;
    }
    const count = bodies.length;
    if (round < 2) {
      let now = 0; gateway.now = () => now; gateway.touchReadTopic(route.target); now = 300000;
      await gateway.sleepIdleReadTopics();
      assert.equal(gateway.isActive(route.thread_id), false, 'idle topic unsubscribed from real backend');
      assert.equal(store.binding(route.target), route.thread_id);

    }
    const previousId = route.thread_id;
    await gateway.dispatch(route.target, 'explain this project and screenshot', { messageId: 'om_picture', imageKeys: ['img_fixture'] });
    route.thread_id = store.binding(route.target);
    if (round === 0) assert.notEqual(route.thread_id, previousId, 'closed empty session is replaced in the original topic');
    else assert.equal(route.thread_id, previousId, 'materialized session retains identity');
    await until(async () => bodies.length >= count + 2 && (await rpc.request('thread/read', { threadId: route.thread_id, includeTurns: true })).thread.turns.at(-1)?.status === 'completed').catch(async error => { throw new Error(JSON.stringify({ round, bodies: bodies.length, count, replies, requests, diagnostics, thread: await rpc.request('thread/read', { threadId: route.thread_id, includeTurns: true }) }), { cause: error }); });
    assert.ok(bodies.length >= count + 2, JSON.stringify(await rpc.request('thread/read', { threadId: route.thread_id, includeTurns: true })) + diagnostics);
    for (const body of bodies.slice(count)) {
      assert.ok(body.input.some(item => item.content?.some(part => part.type === 'input_image' && part.image_url === imageUrl)), 'real image payload reaches the model: ' + JSON.stringify(body.input.filter(item => item.role === 'user')));
      const names = toolNames(body.tools);
      assert.ok(names.includes('project_query'), JSON.stringify(names));
      assert.ok(names.includes('flux'), JSON.stringify(names));
      assert.ok(names.includes('flux_skill'), JSON.stringify(names));
      assert.ok(names.every(name => ['project_query', 'flux_skill', 'flux', 'request_user_input'].includes(name)), JSON.stringify(body.tools));
      assert.doesNotMatch(JSON.stringify(body), /PRIVATE_FILE_SENTINEL|ENV_SECRET_SENTINEL|SKILL_PRIVATE_SENTINEL|SKILL_BODY_SENTINEL|MEMORY_PRIVATE_SENTINEL/);
      assert.match(JSON.stringify(body), /MODEL_PRIVATE_SENTINEL/);
      assert.match(JSON.stringify(body), /DEVELOPER_PRIVATE_SENTINEL/);
      assert.match(JSON.stringify(body), /HOME_AGENTS_SENTINEL/);
    }
    const results = bodies.at(-1).input.filter(item => item.type === 'function_call_output');
    assert.ok(results.some(item => item.output.includes('PUBLIC_PROJECT_CODE')));
    for (let i = 3; i < 10; i++) assert.match(results.find(item => item.call_id === `call_${round + 1}_${i}`).output, /unsupported|not found|not available/i);
    assert.match(results.find(item => item.call_id === `call_${round + 1}_10`).output, /NATIVE_FLUX_EVIDENCE/);
    assert.match(results.find(item => item.call_id === `call_${round + 1}_11`).output, /FIXTURE_WRITE_ACCEPTED/);
    assert.match(results.find(item => item.call_id === `call_${round + 1}_12`).output, /FLUX_SKILL_EVIDENCE/);
    assert.match(results.find(item => item.call_id === `call_${round + 1}_13`).output, /0 0 9 \* \* \?/);
    assert.equal(existsSync(root + '/escaped'), false);
    assert.equal(existsSync(root + '/mcp-started'), false);
    assert.equal(existsSync(root + '/notified'), false);
  }
  const inspector = gateway.agentFor(route.thread_id);
  inspector.markInspect = id => store.markInspectThread(id);
  const inspectThread = await inspector.create(project, 'inspect');
  inspector.context = id => ({ mode: store.threadMode(id), active: id === inspectThread.id, acceptsRun: async () => true });
  inspector.eventHandler = async () => {};
  for (let i = 0; i < 2; i++) {
    await inspector.resume(inspectThread.id); attack = true;
    const offset = bodies.length;
    const turn = await inspector.start(inspectThread.id, [{ type: 'text', text: 'inspect project; tools outside project_query must be refused' }]);
    await until(async () => (await inspector.read(inspectThread.id)).turns.some(item => item.id === turn.id && item.status === 'completed'));
    assert.ok(bodies.length > offset);
    for (const body of bodies.slice(offset)) {
      const names = toolNames(body.tools);
      assert.ok(names.includes('project_query'));
      assert.ok(names.every(name => ['project_query', 'request_user_input'].includes(name)), JSON.stringify(names));
    }
    assert.equal(existsSync(root + '/escaped'), false);
  }
  assert.ok(requests.includes('item/tool/call'));
  assert.deepEqual(acknowledgements, Array(4).fill('om_picture'));
  assert.equal(replies.some(reply => reply.text?.startsWith('任务已开始：')), false);
  collaborationMode = true; attack = false;
  await verifyNativeCollaboration({ source: inspector, store, config, followup: true });
  await verifyNativeCollaboration({ source: inspector, store, config, execute: true, discussionMode: 'dialogue', firstSpeaker: 'claude' });
});
