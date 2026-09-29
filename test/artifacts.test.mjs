import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync, symlinkSync, linkSync, openSync, closeSync, ftruncateSync } from 'node:fs';
import { join } from 'node:path';
import { extractFiles, fileInstructions, snapshotFile, MAX_FILE_BYTES } from '../src/artifacts.mjs';
const token = 'a'.repeat(32);
const declaration = path => '```god-file\n' + JSON.stringify({ token, path }) + '\n```';

test('explicit declarations preserve text and filenames; paths, links and nested examples are inert', () => {
  assert.match(fileInstructions(token), /不要上传与任务无关/);
  assert.deepEqual(extractFiles('完成\n' + declaration('exports/中文 空格.xlsx')), { text: '完成', files: [{ token, path: 'exports/中文 空格.xlsx' }] });
  for (const text of ['[报告](exports/a.xlsx)', '/tmp/a.pdf', '````text\n' + declaration('x') + '\n````', '```markdown\n' + declaration('x') + '\n```', declaration('x').split('\n').map(line => '> ' + line).join('\n')]) {
    assert.deepEqual(extractFiles(text), { text, files: [] });
  }
  assert.equal(extractFiles(declaration('a') + '\n' + declaration('b')).files.length, 2);
  for (const json of ['null', '[]', '{}', '{"token":"a","path":"a"}', JSON.stringify({ token, path: 'a', chatId: 'elsewhere' }), '{bad']) {
    assert.deepEqual(extractFiles('```god-file\n' + json + '\n```'), { text: '附件声明格式无效，未发送文件。', files: [] });
  }
});

test('bounded snapshots preserve arbitrary bytes and reject outside, secret, link, directory, empty and oversize files', t => {
  const root = realpathSync(mkdtempSync('/tmp/god-artifact-')), project = join(root, 'project');
  mkdirSync(project); mkdirSync(join(project, 'exports'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bytes = Buffer.from([0, 255, 1, 2, 30]);
  const path = 'exports/中文 空格.xlsx'; writeFileSync(join(project, path), bytes);
  assert.deepEqual(snapshotFile(project, path), { name: '中文 空格.xlsx', bytes });
  writeFileSync(join(project, 'empty'), ''); writeFileSync(join(root, 'outside'), 'private');
  writeFileSync(join(project, 'config.json'), 'private'); writeFileSync(join(project, '.env'), 'private');
  symlinkSync(join(root, 'outside'), join(project, 'symlink')); symlinkSync(root, join(project, 'directory-link'));
  linkSync(join(root, 'outside'), join(project, 'hardlink'));
  const fd = openSync(join(project, 'large'), 'w'); ftruncateSync(fd, MAX_FILE_BYTES + 1); closeSync(fd);
  for (const p of ['', '../outside', join(root, 'outside'), 'exports/../config.json', './config.json', 'exports//a', '.env', 'secret.json', 'credentials.json', 'cert.pem', 'config.json', 'symlink', 'directory-link/outside', 'hardlink', 'exports', 'empty', 'large', 'missing', 'C:\\private.txt', 'abc\n.txt']) assert.throws(() => snapshotFile(project, p), undefined, p);
  const max = openSync(join(project, 'max'), 'w'); ftruncateSync(max, MAX_FILE_BYTES); closeSync(max);
  assert.equal(snapshotFile(project, 'max').bytes.length, MAX_FILE_BYTES);
  const frozen = snapshotFile(project, path); writeFileSync(join(project, path), 'replacement');
  assert.deepEqual(frozen.bytes, bytes);
});

test('path replacement while reading is rejected before any snapshot can be uploaded', async t => {
  const fs = await import('node:fs'), { syncBuiltinESMExports } = await import('node:module');
  const root = realpathSync(mkdtempSync('/tmp/god-artifact-race-'));
  mkdirSync(join(root, 'exports')); writeFileSync(join(root, 'exports/report.csv'), 'intended');
  mkdirSync(join(root, 'other')); writeFileSync(join(root, 'other/report.csv'), 'unrelated');
  const original = fs.default.readSync;
  t.mock.method(fs.default, 'readSync', (...args) => {
    const count = original(...args);
    fs.renameSync(join(root, 'exports'), join(root, 'before'));
    symlinkSync(join(root, 'other'), join(root, 'exports'));
    return count;
  });
  syncBuiltinESMExports();
  try { assert.throws(() => snapshotFile(root, 'exports/report.csv'), /路径读取期间发生变化/); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); rmSync(root, { recursive: true, force: true }); }
});
