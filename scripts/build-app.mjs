import { runtimeCompatibility } from '../packages/god-core/runtime-compat.mjs';
import { executableDigestBytes } from '../src/evolution-release.mjs';
import { buildUI } from './build-ui.mjs';
import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync, copyFileSync, chmodSync, rmSync, renameSync, mkdtempSync, readdirSync, lstatSync, existsSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function run(bin, args, options = {}) {
  const result = spawnSync(bin, args, { cwd: root, stdio: 'inherit', ...options });
  if (result.error || result.status !== 0) throw new Error(`${bin} failed (${result.status ?? result.error.message})`);
  return result;
}
if (process.platform !== 'darwin') throw new Error('应用构建需要 macOS；产物仅适用于构建机架构。');
// Homebrew Node may depend on dylibs outside the bundle. Do not ship a broken runtime.
const libraries = run('/usr/bin/otool', ['-L', process.execPath], { encoding: 'utf8', stdio: 'pipe' }).stdout;
if (libraries.split('\n').slice(1).some(line => line.trim() && !/^\s+\/(usr\/lib|System\/Library)\//.test(line))) {
  throw new Error('Node 依赖外部动态库，请用 nodejs.org 官方发行版（例如 nvm 安装）构建。');
}
const dist = resolve(process.env.DARWIN_BUILD_OUTPUT ?? join(root, 'dist'));
mkdirSync(dist, { recursive: true });
const staging = mkdtempSync(join(dist, '.build-'));
const app = join(staging, 'Darwin.app'), contents = join(app, 'Contents');
const resources = join(contents, 'Resources'), code = join(resources, 'app');
try {
  mkdirSync(join(contents, 'MacOS'), { recursive: true });
  mkdirSync(join(resources, 'runtime'), { recursive: true });
  copyFileSync(join(root, 'assets/DarwinFinch.icns'), join(resources, 'DarwinFinch.icns'));
  mkdirSync(code);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  // Install exactly the locked production dependencies into the artifact; no links to the checkout.
  copyFileSync(join(root, 'package.json'), join(code, 'package.json'));
  copyFileSync(join(root, 'package-lock.json'), join(code, 'package-lock.json'));
  const dependencySource = process.env.DARWIN_BUILD_DEPENDENCIES;
  if (dependencySource) {
    const previous = JSON.parse(readFileSync(join(dependencySource,'build.json'),'utf8'));
    if (previous.node !== process.version || previous.platform !== process.platform || previous.arch !== process.arch ||
        !['package.json','package-lock.json'].every(name=>readFileSync(join(root,name)).equals(readFileSync(join(dependencySource,name))))) throw new Error('复用生产依赖的锁文件、运行时或架构不匹配。');
    run('/bin/cp', ['-cR', join(dependencySource,'node_modules'),join(code,'node_modules')]);
  } else run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: code });
  await buildUI(join(code, 'ui'));
  const bundle = await build({ metafile: true, absWorkingDir: root, entryPoints: {
    'bin/darwin': 'bin/darwin.mjs', 'bin/cli': 'src/cli.mjs',
    'bin/pi-worker': 'src/agents/pi-worker.mjs', 'bin/attachment-worker': 'src/attachment-worker.mjs', 'bin/evolution-worker': 'src/evolution-worker.mjs',
  }, outdir: code, outExtension: { '.js': '.mjs' }, bundle: true, packages: 'external',
  platform: 'node', format: 'esm', target: 'node24', minify: true, keepNames: true,
  sourcemap: false, legalComments: 'eof', define: { GOD_BUNDLED: 'true' } });
  for (const path of ['src/workitems.mjs', 'src/sources/github.mjs', 'src/sources/meegle.mjs', 'src/sources/index.mjs', 'src/sources/cli.mjs', 'src/sources/contract.ts',
    'src/channels/telegram.mjs', 'src/channels/registry.mjs', 'src/sources/local.mjs', 'packages/god-integrations/github-catalog.mjs', 'packages/god-integrations/hindsight.mjs',
    'src/agents/agy.mjs', 'src/agents/discovery.mjs', 'src/agents/history-metadata.mjs', 'src/agents/history-reader.mjs', 'src/agents/context-health.mjs',
    'src/history.mjs', 'src/chat-continuity.mjs', 'src/continuity-management.mjs', 'src/continuity-owners.mjs',
    'packages/god-core/continuity.mjs', 'packages/god-core/continuity-execution.mjs', 'packages/god-core/native-check-profile.mjs',
    'packages/god-workflow/continuity.mjs', 'packages/god-workflow/room/continuity.mjs']) {
    if (!Object.hasOwn(bundle.metafile.inputs, path)) throw new Error(`Missing bundled runtime module: ${path}`);
  }
  mkdirSync(join(code, 'licenses'));
  copyFileSync(join(root, 'src/feishu/HERMES-LICENSE'), join(code, 'licenses/HERMES-LICENSE'));
  copyFileSync(join(root, 'src/feishu/SOURCE.md'), join(code, 'licenses/HERMES-SOURCE.md'));
  const magpieAgentSrc = join(root, 'integrations/magpie-agent');
  if (existsSync(join(magpieAgentSrc, 'darwin.agent.js'))) {
    mkdirSync(join(code, 'magpie-agent'), { recursive: true });
    for (const file of ['package.json', 'darwin.agent.js', 'README.md']) {
      if (existsSync(join(magpieAgentSrc, file))) copyFileSync(join(magpieAgentSrc, file), join(code, 'magpie-agent', file));
    }
  }
  copyFileSync(process.execPath, join(resources, 'runtime/node'));
  // The official Node distribution carries notices for Node and bundled libraries.
  const nodeDir = dirname(process.execPath);
  const bundledRuntime = basename(nodeDir) === 'runtime' && existsSync(join(nodeDir, '../app/build.json'));
  const nodeLicense = bundledRuntime ? join(nodeDir, 'LICENSE') : join(nodeDir, '../LICENSE');
  copyFileSync(nodeLicense, join(resources, 'runtime/LICENSE'));
  chmodSync(join(resources, 'runtime/node'), 0o755);
  run('/usr/bin/clang', ['-O2', '-Wall', '-Wextra', '-Werror', join(root, 'scripts/app-launcher.c'), '-o', join(contents, 'MacOS/darwin')]);
  run('/usr/bin/clang', ['-fobjc-arc', '-fmodules', '-O2', '-Wall', '-Wextra', '-Werror', '-framework', 'Cocoa', '-framework', 'WebKit', '-framework', 'UserNotifications', join(root, 'packages/god-desktop/main.m'), '-o', join(contents, 'MacOS/darwin-desktop')]);
  const revision = run('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: 'pipe' }).stdout.trim();
  const dirty = Boolean(run('git', ['status', '--porcelain'], { encoding: 'utf8', stdio: 'pipe' }).stdout.trim());
  const hash = createHash('sha256');
  for (const entry of readdirSync(join(code, 'bin')).sort()) hash.update(entry).update(readFileSync(join(code, 'bin', entry)));
  hash.update(readFileSync(join(code, 'package-lock.json'))).update(executableDigestBytes(join(contents, 'MacOS/darwin')));
  for (const file of ['index.html','app.js','app.css']) hash.update(file).update(readFileSync(join(code,'ui',file)));
  hash.update(executableDigestBytes(join(contents,'MacOS/darwin-desktop')));
  const sourceFiles = {};
  function sourceIdentity(path) {
    for (const entry of readdirSync(join(root,path),{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
      const name=join(path,entry.name);
      if(entry.isDirectory())sourceIdentity(name);
      else if(entry.isFile())sourceFiles[name]=createHash('sha256').update(readFileSync(join(root,name))).digest('hex');
    }
  }
  for(const path of ['src','bin','packages','scripts','assets'])sourceIdentity(path);
  if (existsSync(join(root, 'integrations/magpie-agent'))) sourceIdentity('integrations/magpie-agent');
  for(const name of ['package.json','package-lock.json'])sourceFiles[name]=createHash('sha256').update(readFileSync(join(root,name))).digest('hex');
  const manifest = { buildFormat: 2, runtimeCompatibility, sourceDigest:createHash('sha256').update(JSON.stringify(sourceFiles)).digest('hex'), sourceFiles, appId: 'dev.darwin.gateway', version: pkg.version, revision, dirty, build: hash.digest('hex'), platform: process.platform, arch: process.arch, node: process.version, builtAt: new Date().toISOString() };
  writeFileSync(join(code, 'build.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.darwin.gateway</string>
<key>CFBundleName</key><string>Darwin</string>
<key>CFBundleDisplayName</key><string>Darwin</string>
<key>CFBundleExecutable</key><string>darwin</string>
<key>CFBundleIconFile</key><string>DarwinFinch.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${pkg.version}</string>
<key>CFBundleVersion</key><string>${pkg.version}</string>
<key>LSUIElement</key><false/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/><key>NSExceptionDomains</key><dict><key>127.0.0.1</key><dict><key>NSExceptionAllowsInsecureHTTPLoads</key><true/></dict></dict></dict>
<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLName</key><string>dev.darwin.gateway</string><key>CFBundleURLSchemes</key><array><string>darwin</string></array></dict></array>
</dict></plist>\n`);
  run(join(contents, 'MacOS/darwin'), ['--version'], { cwd: '/tmp', env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin' } });
  run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app]);
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  // Never embed installation secrets or configuration in the distributable.
  for (const name of ['.env', 'config.json', 'tasks', 'src']) {
    try { lstatSync(join(code, name)); throw new Error(`Unexpected application resource: ${name}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const output = join(dist, 'Darwin.app');
  rmSync(output, { recursive: true, force: true });
  renameSync(app, output);
  const zip = join(dist, `Darwin-${process.arch}.zip`);
  rmSync(zip, { force: true });
  run('/usr/bin/ditto', ['-c', '-k', '--keepParent', output, zip]);
  console.log(`应用：${output}\n安装包：${zip}\n构建：${manifest.build.slice(0, 12)}`);
} finally { rmSync(staging, { recursive: true, force: true }); }
