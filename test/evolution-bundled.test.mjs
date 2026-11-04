import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { managementFixture } from './fixtures/management.mjs';
import { evolutionGit as git } from '../src/evolution-repository.mjs';

test('relocatable installer worker publishes and invokes an actual new CLI from its reviewed commit', { timeout: 15000 }, async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-worker-bundle-'))), root = join(dir, 'source'), installed = join(dir, 'Installed CLI.mjs');
  mkdirSync(root); git(root, ['init', '-b', 'main']); rmSync(join(root, '.git/hooks'), { recursive: true, force: true }); mkdirSync(join(root, '.git/hooks')); git(root, ['config', 'user.name', 'Fixture']); git(root, ['config', 'user.email', 'fixture@example.invalid']); git(root, ['config', 'commit.gpgsign', 'false']); git(root, ['config', 'core.hooksPath', join(root, '.git/hooks')]);
  writeFileSync(join(root, 'cli.mjs'), 'process.stdout.write("old")'); git(root, ['add', '.']); git(root, ['commit', '-m', 'baseline']);
  const config = { appId: 'cli_fixture', ownerOpenId: 'owner', botOpenId: 'bot', projects: { p: root }, stateDir: join(dir, 'state'), configPath: join(dir, 'config.json'),
    evolution: { enabled: true, targets: { loopx: { project: 'p', verify: [[process.execPath, '-e', 'require("node:assert/strict").equal(require("node:child_process").execFileSync(process.execPath,["cli.mjs"],{encoding:"utf8"}),"new")']],
      install: [['god:copy']], rollback: [['god:restore']], files: [{ from: 'cli.mjs', to: installed }],
      health: [[process.execPath, '-e', 'require("node:assert/strict").equal(require("node:child_process").execFileSync(process.execPath,[process.argv[1]],{encoding:"utf8"}),"new")', installed]] } } } };
  writeFileSync(config.configPath, JSON.stringify(config));
  const f = managementFixture(t, config); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const candidate = f.gateway.evolution.enqueue({ target: 'loopx', key: 'cli-output', title: 'Return new output', requirement: 'CLI returns new.', evidence: 'Owner fixture.' });
  await f.gateway.evolution.tick(); await f.gateway.idle();
  let row = f.store.evolution(candidate.id), collab = f.store.collaboration(row.collaborationId), run = f.store.runRecord(collab.activeRunId);
  writeFileSync(join(row.workspace, 'cli.mjs'), 'process.stdout.write("new")'); await f.complete(run.sessionId, 'Implemented.'); await f.gateway.idle();
  row = f.store.evolution(candidate.id); collab = f.store.collaboration(row.collaborationId); run = f.store.runRecord(collab.activeRunId);
  await f.complete(run.sessionId, JSON.stringify({ snapshotId: collab.reviewSnapshot.id, verdict: 'pass', summary: 'Verified CLI.', findings: [] })); await f.gateway.idle();
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline && f.store.evolution(candidate.id).state !== 'installed') { await f.gateway.evolution.tick(); await delay(20); }
  assert.equal(f.store.evolution(candidate.id).state, 'installed');
  assert.equal(readFileSync(installed, 'utf8'), 'process.stdout.write("new")');
});
