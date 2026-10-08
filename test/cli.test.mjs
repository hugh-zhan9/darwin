import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('CLI help and version are non-interactive and unknown input fails', () => {
  for (const option of ['--help', '--version']) {
    const result = spawnSync(process.execPath, ['src/cli.mjs', option], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.length > 0);
  }
  const invalid = spawnSync(process.execPath, ['src/cli.mjs', 'invalid'], { encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
});

test('example config fails clearly until actual identity is configured', () => {
  const result = spawnSync(process.execPath, ['src/cli.mjs', 'check', '--config', 'config.example.json'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /尚未填写/);
});

test('doctor CLI reports a missing optional backend SDK without failing during entrypoint import', async t => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'god-doctor-cli-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ appId: 'cli_1234567890abcdef', ownerOpenId: 'ou_test', botOpenId: 'ou_bot', stateDir: dir, projects: { test: dir } }));
  const hook = `import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === '@anthropic-ai/claude-agent-sdk') { const error = new Error('missing'); error.code = 'MODULE_NOT_FOUND'; throw error; }
      const source = specifier.endsWith('/rpc.mjs') ? 'export class CodexRpc { async initialize() {} close() {} }'
        : specifier.endsWith('/feishu/transport.ts') ? 'export class Transport { async execute() { return { authenticated: true }; } close() {} }' : null;
      return source ? { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true } : next(specifier, context);
    }});`;
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook), 'src/cli.mjs', 'doctor', '--json', '--config', configPath], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, FEISHU_APP_SECRET: 'fixture-secret' }, timeout: 10000 });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.checks.find(check => check.name === 'Claude 依赖').state, 'error');
  assert.equal(report.modelProbe, false); assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret/);
});
