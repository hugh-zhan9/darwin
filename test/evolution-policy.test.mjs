import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evolutionSettings, policyDigest, grantEvolutionWorkspace, revokeEvolutionWorkspace, evolutionCwdAllowed } from '../src/evolution-policy.mjs';
import { parseEvolutionDiscovery } from '../src/evolution-prompts.mjs';

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-evolution-policy-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source'); mkdirSync(source);
  return { dir, config: { ownerOpenId: 'owner', projects: { tools: source }, evolution: { enabled: true, targets: { flux: {
    project: 'tools', verify: [['node', '--version']], prepare: [], install: [['node', '--version']], health: [['node', '--version']],
    files: [{ from: 'dist/flux', to: join(dir, 'installed/flux') }],
  } } } } };
}

test('evolution is opt-in and recipes bind to an allowed project and fixed commands', t => {
  assert.equal(evolutionSettings({ projects: {} }).enabled, false);
  const { config } = fixture(t), settings = evolutionSettings(config);
  assert.equal(settings.executor, 'codex'); assert.equal(settings.reviewer, 'claude');
  assert.equal(settings.targets.flux.project, 'tools');
  for (const mutate of [c => c.evolution.targets.flux.project = 'missing', c => c.evolution.targets.bad = c.evolution.targets.flux,
    c => c.evolution.targets.flux.verify = [], c => c.evolution.targets.flux.install = 'echo yes',
    c => c.evolution.targets.flux.files[0].from = '../secret', c => c.evolution.targets.flux.files[0].to = 'relative',
    c => c.evolution.targets.flux.verify = [['go', 'test', './...']], c => c.evolution.targets.flux.install = [['sh', '-c', 'echo unsafe']],
    c => c.evolution.reviewer = 'codex', c => c.evolution.targets.flux.sourceOnly = ['src']]) {
    const copy = structuredClone(config); mutate(copy); assert.throws(() => evolutionSettings(copy));
  }
});

test('owner recipe drift changes the policy digest regardless of object key ordering', t => {
  const { config } = fixture(t), before = policyDigest(config);
  const reordered = { evolution: config.evolution, projects: config.projects, ownerOpenId: config.ownerOpenId };
  assert.equal(policyDigest(reordered), before);
  config.evolution.targets.flux.health[0].push('--help'); assert.notEqual(policyDigest(config), before);
});

test('workspace permission is exact, process-local and revocable', t => {
  const { config, dir } = fixture(t), work = join(dir, 'work'), child = join(work, 'child'); mkdirSync(work); mkdirSync(child);
  assert.equal(evolutionCwdAllowed(config, work), false);
  grantEvolutionWorkspace(config, 'candidate', work);
  assert.equal(evolutionCwdAllowed(config, work), true);
  assert.equal(evolutionCwdAllowed(config, child), false);
  assert.equal(evolutionCwdAllowed(structuredClone(config), work), false);
  revokeEvolutionWorkspace(config, 'candidate'); assert.equal(evolutionCwdAllowed(config, work), false);
});

test('model-supplied inherited object properties are not allowed target names', () => {
  const source = { sourceRunId: 'run' }, targets = { flux: {} };
  for (const target of ['__proto__', 'constructor', 'toString']) assert.throws(() => parseEvolutionDiscovery(JSON.stringify({ candidates: [{ target, key: 'valid-topic', title: 'title', requirement: 'goal', evidence: 'proof', sourceRunId: 'run' }] }), source, targets), /复盘目标/);
});
