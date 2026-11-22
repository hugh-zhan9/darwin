import assert from 'node:assert/strict';
import { execFileSync, fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { fingerprint } from '../../src/evolution-policy.mjs';
import { git } from './delivery-evolution-git.mjs';

// The process models just the designated plugin instance. It imports the
// installed file on startup and answers health requests from its loaded code.
if (process.argv[2] === 'serve-installed-plugin') {
  const [file, commit] = process.argv.slice(3);
  const sha256 = fingerprint(readFileSync(file));
  let value;
  try { value = createRequire(import.meta.url)(file); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; value = null; }
  process.on('message', () => process.send({ commit, sha256, value, pid: process.pid }));
  process.send('ready');
}

export async function localPluginInstance(t) {
  let child, deployment;
  const assertions = [];
  async function health() {
    assert.ok(child?.connected && child.exitCode === null);
    const reply = once(child, 'message', { signal: AbortSignal.timeout(3000) });
    child.send('health');
    return (await reply)[0];
  }
  async function start({ bare, releaseRef, file, destination }, commit) {
    assert.equal(git(bare, 'rev-parse', releaseRef), commit);
    const verified = execFileSync('/usr/bin/git', ['-C', bare, 'cat-file', 'blob', `${commit}:${file}`]);
    assert.deepEqual(readFileSync(destination), verified);
    if (child) {
      const exited = once(child, 'exit');
      child.disconnect();
      await exited;
    }
    child = fork(new URL(import.meta.url), ['serve-installed-plugin', destination, commit], { execArgv: [] });
    const [ready] = await once(child, 'message', { signal: AbortSignal.timeout(3000) });
    assert.equal(ready, 'ready');
    return health();
  }
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const facts = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const live = req.url === '/activate' ? await start(deployment, facts.mergeCommit) : await health();
      assert.equal(live.commit, facts.mergeCommit);
      assert.equal(live.sha256, facts.artifactDigest);
      assert.equal(live.value, 1);
      if (req.url === '/assert') {
        assert.equal(facts.assertionFile, deployment.destination);
        const result = spawnSync(process.execPath, ['--check', facts.assertionFile], { encoding: 'utf8' });
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        assertions.push({ commit: live.commit, path: facts.assertionFile, code: result.status });
        live.passed = result.status === 0;
      } else assert.ok(['/activate', '/inspect'].includes(req.url));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(live));
    } catch (error) {
      res.writeHead(500).end(error.stack);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    if (child?.connected) {
      const exited = once(child, 'exit');
      child.disconnect();
      await exited;
    }
  });
  return { assertions, health, origin: `http://127.0.0.1:${server.address().port}`,
    start: (config, commit) => { deployment = config; return start(config, commit); } };
}
