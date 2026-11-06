import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

async function client(server) {
  const ticket = await fetch(server.origin + '/api/tickets', { method: 'POST', headers: { Authorization: 'Bearer ' + server.bootstrap } }).then(r => r.json());
  const pair = await fetch(server.origin + '/api/pair', { method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: new URL(ticket.url).hash.slice(8) }) });
  assert.equal(pair.status, 200);
  const cookie = pair.headers.get('set-cookie').split(';')[0], { csrf } = await pair.json();
  return async (path, body, status = 200) => {
    const response = await fetch(server.origin + '/api' + path, { method: body ? 'POST' : 'GET', headers: { Cookie: cookie, Origin: server.origin, 'X-God-Csrf': csrf, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const value = await response.json(); assert.equal(response.status, status, JSON.stringify(value)); return value;
  };
}

test('two paired clients carry one requirement through decisions, real Git/checks, release acceptance and unknown recovery', async t => {
  const f = workbenchFixture(t), assets = mkdtempSync('/tmp/god-e2e-ui-');
  writeFileSync(join(assets, 'index.html'), '<main>isolated contract fixture</main>');
  const servers = []; t.after(async () => { for (const s of servers) await s.close(); rmSync(assets, { recursive: true, force: true }); });
  const open = async () => { const s = new WorkbenchServer({ gateway: f.gateway, assets }); await s.start(); servers.push(s); return s; };
  let server = await open(); const browser = await client(server), desktop = await client(server);
  f.git(['config', 'user.name', 'Fixture']); f.git(['config', 'user.email', 'fixture@example.invalid']);
  const project = f.w.project('p'); await browser('/projects', { ...project, projectId: 'p', expectedRevision: project.revision, environments: [{ id: 'qa', host: 'fixture.invalid', tenant: 'fixture', environment: 'qa', job: 'service', repoIndex: 0, healthCommands: [[process.execPath, '-e', 'process.stdout.write("healthy")']], rollback: 'previous fixture commit' }] });
  const list = await desktop('/requirements', { projectId: 'p' }); assert.equal(list.items.length, 1);
  const selected = list.items[0], prepared = await browser('/requirements/prepare', { projectId: 'p', objectId: selected.id, type: selected.type });
  const input = { projectId: 'p', objectId: selected.id, type: selected.type, snapshotId: prepared.snapshotId, mappingRevision: prepared.mappingRevision };
  const starts = await Promise.all([browser('/deliveries', { ...input, requestKey: randomUUID() }), desktop('/deliveries', { ...input, requestKey: randomUUID() })]);
  const id = starts[0].id, path = '/deliveries/' + id; assert.equal(starts[1].id, id); await f.w.idle(); assert.equal(f.calls.filter(c => c.method === 'start').length, 1);
  await f.finish(id, { questions: [{ id: 'scope', text: '确认影响范围', options: ['仅当前服务', '扩大范围'] }] });
  let d = await desktop(path); assert.equal(d.state, 'needs_decision');
  await browser(path + '/actions', { action: 'decide', expectedRevision: d.revision, note: '仅当前服务', requestKey: randomUUID() }); await f.w.idle();
  await f.finish(id); await f.finish(id); d = await browser(path); assert.equal(d.approvalReady, true);
  const approval = { action: 'decide', expectedRevision: d.revision, approveImplementation: true, note: '确认完整方案并开发', requestKey: randomUUID() };
  await browser(path + '/actions', approval); await desktop(path + '/actions', { ...approval, requestKey: randomUUID() }, 409); await f.w.idle();
  writeFileSync(join(f.w.row(id).workspaces[0].path, 'main.txt'), 'fixture feature\n');
  await f.finish(id); await f.finish(id); d = await desktop(path); assert.equal(d.state, 'verified'); assert.equal(d.checkEvidence[0][0].code, 0); assert.equal(d.decisions.at(-1).implementationAuthorized, true);
  const git = await browser(path + '/actions', { action: 'prepare_git', expectedRevision: d.revision, message: 'fixture delivery', push: false });
  await browser('/git/' + git.id + '/actions', { action: 'confirm', expectedRevision: git.revision, payloadHash: git.payloadHash });
  await desktop('/git/' + git.id + '/actions', { action: 'confirm', expectedRevision: git.revision, payloadHash: git.payloadHash }, 409);
  assert.equal(f.git(['show', 'HEAD:main.txt']), 'baseline');
  let deploys = 0, loseReceipt = false;
  f.w.releases.adapter = { target: async e => ({ host: e.host, tenant: e.tenant, environment: e.environment, job: e.job, serviceId: 'service-1' }), deploy: async () => { deploys++; if (loseReceipt) throw Error('accepted but receipt lost'); return { state: 'deployed' }; }, inspect: async () => ({ state: 'unknown', reason: 'original operation not yet proven' }), close() {} };
  d = await browser(path); let release = await browser(path + '/actions', { action: 'prepare_release', expectedRevision: d.revision, environmentIds: ['qa'], changeContent: 'fixture only' });
  await desktop('/releases/' + release.id + '/actions', { action: 'confirm', expectedRevision: release.revision, payloadHash: 'wrong-version' }, 409); assert.equal(deploys, 0);
  await browser('/releases/' + release.id + '/actions', { action: 'confirm', expectedRevision: release.revision, payloadHash: release.payloadHash }); await f.w.idle();
  d = await desktop(path); const accepted = d.releases.find(r => r.id === release.id); assert.equal(d.state, 'completed'); assert.equal(accepted.state, 'verified'); assert.equal(accepted.steps[0].verification[0].code, 0); assert.equal(deploys, 1);
  // A second explicitly authorized fixture release loses its external receipt.
  // Neither transport reconnection nor inspection may replay that write.
  loseReceipt = true; release = await browser(path + '/actions', { action: 'prepare_release', expectedRevision: d.revision, environmentIds: ['qa'], changeContent: 'unknown receipt fixture' });
  await browser('/releases/' + release.id + '/actions', { action: 'confirm', expectedRevision: release.revision, payloadHash: release.payloadHash }); await f.w.idle();
  await server.close(); servers.pop(); server = await open(); const reopened = await client(server);
  d = await reopened(path); assert.equal(d.id, id); assert.ok(d.artifacts.some(a => a.stage === 'analyze' && a.valid));
  const observed = await reopened('/releases/' + release.id + '/actions', { action: 'inspect' }); assert.equal(observed.state, 'unknown'); assert.equal(deploys, 2);
  await reopened('/releases/' + release.id + '/actions', { action: 'confirm', expectedRevision: release.revision, payloadHash: release.payloadHash }, 409); assert.equal(deploys, 2);
  assert.ok(f.w.releases.row(release.id).owners.every(o => f.w.db.ownership.get(o.resource_key).active));
});
