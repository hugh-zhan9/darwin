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
