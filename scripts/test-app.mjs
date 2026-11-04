import { build } from 'esbuild';
import { mkdtempSync, mkdirSync, copyFileSync, rmSync, existsSync, readFileSync, readdirSync, lstatSync, realpathSync } from 'node:fs';
import { resolve, join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { godApplicationDigest } from '../src/evolution-release.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifact = join(root, 'dist/God Gateway.app');
const stage = realpathSync(mkdtempSync('/tmp/god-app-test-'));
function run(bin, args, options = {}) {
  const result = spawnSync(bin, args, { cwd: stage, stdio: 'inherit', ...options });
  if (result.error || result.status !== 0) throw new Error(`App verification failed: ${bin} (${result.status ?? result.error.message})`);
  return result;
}
try {
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', artifact]);
  // Relocation, a space in the application path, no Node on PATH, and no checkout cwd.
  const app = join(stage, 'Relocated Gateway.app'); run('/bin/cp', ['-cR', artifact, app]);
  assert.notEqual(lstatSync(join(app, 'Contents/MacOS/god')).ino, lstatSync(join(artifact, 'Contents/MacOS/god')).ino);
  const code = join(app, 'Contents/Resources/app'), node = join(app, 'Contents/Resources/runtime/node');
  const executable = join(app, 'Contents/MacOS/god');
  const env = { HOME: stage, PATH: '/usr/bin:/bin', GOD_DATA_DIR: join(stage, 'not-configured') };
  for (const arg of ['--version', '--help']) run(executable, [arg], { env });
  for (const name of ['src', 'ref', 'test', '.env', 'config.json', '.state', 'sources', 'tasks', 'node_modules/esbuild', 'node_modules/typescript']) assert.equal(existsSync(join(code, name)), false, name);
  function inspect(dir) {
    for (const item of readdirSync(dir)) {
      const path = join(dir, item), stat = lstatSync(path);
      if (stat.isSymbolicLink()) assert.ok(!relative(app, realpathSync(path)).startsWith('..'), `External symlink: ${path}`);
      else if (stat.isDirectory()) inspect(path);
    }
  }
  inspect(app);
  assert.equal(godApplicationDigest(app), godApplicationDigest(artifact), 'Relocated application bytes, runtime, dependencies and links');
  assert.equal(JSON.parse(readFileSync(join(code, 'build.json'))).appId, 'dev.god.gateway');
  // Compile existing behavioral tests with the same settings, beside the shipped workers.
  // Only the temporary copy receives tests; the signed artifact remains untouched.
  const tests = ['test/source-cli.test.mjs', 'test/github-source.test.mjs', 'test/meegle-source.test.mjs', 'test/health.test.mjs', 'test/attachments.test.mjs', 'test/integration/claude.test.mjs', 'test/integration/pi.test.mjs', 'test/integration/pi-mcp.test.mjs', 'test/evolution-bundled.test.mjs', 'test/usage.test.mjs'];
  mkdirSync(join(code,'bin/fixtures/meegle'),{recursive:true});
  for(const fixture of ['empty-query.json','comment-add-success.json','comment-list-nonempty.json'])copyFileSync(join(root,'test/fixtures/meegle',fixture),join(code,'bin/fixtures/meegle',fixture));
  const entries = Object.fromEntries(tests.map((path, i) => [`bin/verify-${i}.test`, path]));
  await build({ absWorkingDir: root, entryPoints: entries, outdir: code, outExtension: { '.js': '.mjs' },
    bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node24', minify: true,
    keepNames: true, sourcemap: false, define: { GOD_BUNDLED: 'true' } });
  run(node, ['--test', '--test-concurrency=1', ...tests.map((_, i) => join(code, `bin/verify-${i}.test.mjs`))], { env: { ...env, PATH: `${dirname(node)}:${env.PATH}` } });
  console.log('应用搬迁、内置运行时、生产依赖、附件/自迭代 worker、Claude/pi 子进程验证通过。');
} finally { rmSync(stage, { recursive: true, force: true }); }
