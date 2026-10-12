import test from 'node:test';
import assert from 'node:assert/strict';
import { safeError, agentError, logEvent } from '../src/diagnostics.mjs';

test('diagnostics retain the status and request ID while removing credentials and URL secrets', () => {
  const error = new Error('401 invalid_api_key request id: req_123 sk-private-key Bearer bearer-value api_key="json-secret" refresh_token: refresh-value\nCookie: cookie-value\nhttps://user:pass@example.com/v1?token=url-secret#hidden bot-secret');
  const value = safeError(error, ['bot-secret']);
  assert.match(value, /401 invalid_api_key request id: req_123/);
  assert.match(value, /https:\/\/example.com\/v1/);
  for (const secret of ['sk-private-key', 'bearer-value', 'json-secret', 'refresh-value', 'cookie-value', 'user:pass', 'url-secret', 'hidden', 'bot-secret']) assert.ok(!value.includes(secret), secret);
  assert.equal(safeError('a'.repeat(3000)).length, 1800);
  assert.match(agentError(error, 'codex'), /Codex 认证失败/);
  assert.match(agentError(new Error('socket closed'), 'codex'), /socket closed/);
});

test('structured logs allow only correlation metadata and bounded redacted errors', () => {
  const lines = [];
  logEvent(line => lines.push(line), 'test.failure', { backend: 'codex', runId: 'run', sessionId: 'session', prompt: 'PRIVATE_INPUT', input: 'PRIVATE_INPUT', auth: 'PRIVATE_AUTH' }, new Error('request failed', { cause: { code: 401, message: 'sk-secret' } }));
  const row = JSON.parse(lines[0]);
  assert.ok(Number.isFinite(Date.parse(row.time)));
  assert.equal(row.runId, 'run'); assert.equal(row.sessionId, 'session'); assert.equal(row.code, 401);
  assert.equal(row.error, 'request failed'); assert.equal(row.cause, '[redacted]');
  assert.doesNotMatch(lines[0], /PRIVATE_|sk-secret/);
});

test('all cookie pairs and Set-Cookie attributes are removed, including quoted headers', () => {
  for (const raw of ['Cookie: id=first-secret; session=second-secret; csrf=third-secret', 'Set-Cookie: session=first-secret; Path=/second-secret; SameSite=third-secret', '"Cookie": "id=first-secret; session=second-secret; csrf=third-secret"']) {
    const result = safeError('HTTP 401\n' + raw + '\nrequest id: req_cookie');
    assert.doesNotMatch(result, /first-secret|second-secret|third-secret/);
    assert.match(result, /HTTP 401/); assert.match(result, /req_cookie/);
  }
});

test('empty first-turn persistence has a user-facing explanation while diagnostics retain its detail', () => {
  const error = new Error('failed to read thread: thread-store internal error: failed to read session metadata /private/session.jsonl: rollout at /private/session.jsonl is empty');
  assert.match(agentError(error, 'codex'), /新会话记录尚未写入.*订阅/);
  assert.doesNotMatch(agentError(error, 'codex'), /\/private\//);
  assert.match(safeError(error), /rollout at/);
});
