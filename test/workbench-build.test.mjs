import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { verifyGodBuild } from '../src/evolution-release.mjs';

test('format 2 build attests the bundled UI and desktop executable, rejecting tampering and unknown formats', t => {
  const root = mkdtempSync('/tmp/god-build-proof-'), app = join(root, 'God.app/Contents/Resources/app'), mac = join(root, 'God.app/Contents/MacOS');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of [join(app, 'bin'), join(app, 'ui'), mac]) mkdirSync(path, { recursive: true });
  const hash = createHash('sha256');
  writeFileSync(join(app, 'bin/darwin.mjs'), 'code'); hash.update('darwin.mjs').update('code');
  writeFileSync(join(app, 'package-lock.json'), 'lock'); hash.update('lock');
  writeFileSync(join(mac, 'darwin'), 'launcher'); hash.update('launcher');
  for (const file of ['index.html', 'app.js', 'app.css']) { writeFileSync(join(app, 'ui', file), file); hash.update(file).update(file); }
  writeFileSync(join(mac, 'darwin-desktop'), 'desktop'); hash.update('desktop');
  const manifest = { buildFormat: 2, appId: 'dev.darwin.gateway', revision: 'approved', dirty: false, platform: process.platform, arch: process.arch, build: hash.digest('hex') }, path = join(app, 'build.json');
  writeFileSync(path, JSON.stringify(manifest)); assert.equal(verifyGodBuild(path, 'approved').buildFormat, 2);
  for (const [file, original] of [[join(app, 'ui/app.js'), 'app.js'], [join(mac, 'darwin-desktop'), 'desktop']]) { writeFileSync(file, 'changed'); assert.throws(() => verifyGodBuild(path, 'approved'), /哈希/); writeFileSync(file, original); }
  writeFileSync(path, JSON.stringify({ ...manifest, buildFormat: 3 })); assert.throws(() => verifyGodBuild(path, 'approved'), /构建格式/);
});
