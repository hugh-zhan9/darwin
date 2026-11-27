#!/usr/bin/env node
// Prints recipes only: no configuration writes, installation or model calls.
import { readFileSync, existsSync, accessSync, constants, realpathSync } from 'node:fs';
import { dirname, join, resolve, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const parent = resolve(process.argv[2] ?? fileURLToPath(new URL('../../', import.meta.url))), home = homedir();
const projects = Object.fromEntries(['god', 'loopx', 'flux'].map(name => [name, realpathSync(join(parent, name))]));
const executable = name => {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const path = join(dir, name); try { accessSync(path, constants.X_OK); return resolve(path); } catch { /* Next entry. */ }
  }
  return join(home, '.local/bin', name);
};
const sourceOnly = ['test', 'tests', 'docs', 'examples', '.loopx', 'README.md', '.gitignore', 'config.example.json'];
const app = join(home, 'Applications/Darwin.app/Contents'), built = 'dist/Darwin.app/Contents';
const node = join(app, 'Resources/runtime/node'), npm = realpathSync(executable('npm'));
const npmCommand = (...args) => [node, npm, ...args];
const god = {
  project: 'god', setup: [npmCommand('ci', '--ignore-scripts')], verify: [npmCommand('run', 'check'), npmCommand('test')],
  prepare: [npmCommand('run', 'build:app'), npmCommand('run', 'test:app')], install: [npmCommand('run', 'install:app')],
  health: [[join(app, 'MacOS/darwin'), 'doctor', '--json']], sourceOnly,
  files: [
    { from: built + '/Resources/app/bin', to: join(app, 'Resources/app/bin'), inputs: ['src', 'packages', 'bin', 'scripts', 'package.json', 'package-lock.json', 'tsconfig.json'] },
    { from: built + '/Resources/app/build.json', to: join(app, 'Resources/app/build.json'), inputs: ['src', 'packages', 'bin', 'scripts', 'package.json', 'package-lock.json'] },
    { from: built + '/Resources/app/package-lock.json', to: join(app, 'Resources/app/package-lock.json'), inputs: ['package-lock.json'] },
    { from: built + '/Resources/app/ui', to: join(app, 'Resources/app/ui'), inputs: ['packages/god-ui', 'scripts/build-ui.mjs', 'package.json', 'package-lock.json'] },
    { from: built + '/MacOS/darwin-desktop', to: join(app, 'MacOS/darwin-desktop'), inputs: ['packages/god-desktop', 'scripts/build-app.mjs'] },
    { from: built + '/Info.plist', to: join(app, 'Info.plist'), inputs: ['scripts/build-app.mjs'] },
    { from: built + '/MacOS/darwin', to: join(app, 'MacOS/darwin'), inputs: ['scripts/app-launcher.c'] },
  ],
};
const loopxBin = executable('loopx'), prefix = dirname(dirname(loopxBin));
if (dirname(loopxBin) !== join(prefix, 'bin')) throw new Error('loopx 入口不符合 npm prefix/bin 布局，请手工配置路径。');
const pkg = JSON.parse(readFileSync(join(projects.loopx, 'package.json'))), installedPackage = join(prefix, 'lib/node_modules', pkg.name);
const packageFiles = [...new Set(['package.json', ...pkg.files.filter(path => !path.startsWith('!')).map(path => path.replace(/\/$/, ''))])].filter(path => existsSync(join(projects.loopx, path)));
const { LOOPX_BUNDLED_SKILLS } = await import(pathToFileURL(join(projects.loopx, 'src/install-discovery.mjs')).href);
const loopx = {
  project: 'loopx', setup: [['npm', 'ci', '--ignore-scripts']], verify: [['npm', 'test']], prepare: [],
  install: [['npm', 'install', '--global', '--ignore-scripts', '--prefix', prefix, '{workspace}'], ['node', 'src/cli.mjs', 'install-skills', '--target', 'all', '--yes', '--add-agent-guidance', '--json']],
  health: [[loopxBin, 'version', '--json']], sourceOnly,
  files: packageFiles.map(from => ({ from, to: join(installedPackage, from) })),
};
for (const installed of [join(home, '.agents/skills'), join(home, '.claude/skills')]) {
  for (const name of [...LOOPX_BUNDLED_SKILLS, 'shared']) loopx.files.push({ from: 'skills/' + name, to: join(installed, name) });
}
for (const to of [join(home, '.codex/AGENTS.md'), join(home, '.claude/CLAUDE.md')]) loopx.files.push({ from: 'templates/working-agreement.md', to, block: 'prompt-first-routing' });
const agentGo = join(home, '.local/bin/agent-go');
const flux = {
  project: 'flux', verify: [[agentGo, 'test', './...']], prepare: [[agentGo, 'build', '-o', 'dist/evolution-flux', './cmd/flux']],
  install: [['god:copy']], rollback: [['god:restore']], health: [[process.env.FLUX_BIN ?? executable('flux'), '--help']], sourceOnly,
  files: [
    { from: 'dist/evolution-flux', to: process.env.FLUX_BIN ?? executable('flux'), inputs: ['cmd', 'internal', 'go.mod', 'go.sum'] },
    { from: 'skills/flux', to: process.env.FLUX_SKILL_PATH ? dirname(process.env.FLUX_SKILL_PATH) : join(home, '.agents/skills/flux') },
  ],
};
console.log(JSON.stringify({ projects, evolution: { enabled: false, executor: 'codex', reviewer: 'claude', targets: { god, loopx, flux } } }, null, 2));
